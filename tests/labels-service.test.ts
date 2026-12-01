import { describe, it, expect, beforeEach } from "vitest"
import { eq } from "drizzle-orm"
import type { Db } from "@/lib/db"
import {
  accounts,
  categories,
  importBatches,
  labelRules,
  transactions,
  users,
} from "@/lib/db/schema"
import {
  applyLabelResults,
  completeDrainedBatches,
  isValidLabelName,
  markRowsFailed,
  normalizeCategoryKey,
  pruneOrphanCategories,
  resetTransactionsForLabelDeletion,
  resolveAndUseCategory,
} from "@/lib/labeller/service"
import { learnRule } from "@/lib/labels/matching"
import { setupTestDb } from "./helpers"

const IBAN = "DE02120300000000202051"

let db: Db
let userId: number
let accountId: number
let batchCounter = 0

function seedBatch(status = "labeling"): string {
  batchCounter++
  const id = `b${batchCounter}`
  db.insert(importBatches)
    .values({ id, userId, fileName: `${id}.csv`, accountId, status })
    .run()
  return id
}

function seedTx(
  batchId: string,
  overrides: Partial<{
    status: string
    labelStatus: string
    labelAttempts: number
    categoryId: number | null
    counterpartyIban: string | null
  }> = {}
): string {
  const id = `tx-${crypto.randomUUID()}`
  db.insert(transactions)
    .values({
      id,
      userId,
      accountId,
      batchId,
      bookingDate: "2026-02-03",
      status: "Gebucht",
      payee: "Vermieter GmbH",
      type: "Ausgang",
      counterpartyIban: IBAN,
      amountCents: -100,
      sourceHash: `hash-${id}`,
      labelStatus: "pending",
      labelAttempts: 0,
      ...overrides,
    })
    .run()
  return id
}

function getTx(id: string) {
  return db.select().from(transactions).where(eq(transactions.id, id)).get()
}

function getBatch(id: string) {
  return db.select().from(importBatches).where(eq(importBatches.id, id)).get()
}

beforeEach(() => {
  ;({ db, userId } = setupTestDb())
  accountId = db
    .insert(accounts)
    .values({ userId, iban: IBAN, name: "Girokonto" })
    .returning()
    .get().id
})

describe("resolveAndUseCategory", () => {
  it("creates a category with origin llm and increments usage", () => {
    db.transaction((tx) => {
      const id1 = resolveAndUseCategory(tx, userId, "Lebensmittel")
      expect(id1).not.toBeNull()
      const id2 = resolveAndUseCategory(tx, userId, "lebensmittel ")
      expect(id2).toBe(id1)
    })

    const cat = db.select().from(categories).all()[0]
    expect(cat.origin).toBe("llm")
    expect(cat.usageCount).toBe(2)
    expect(cat.nameKey).toBe("lebensmittel")
  })
})

describe("applyLabelResults increments usageCount", () => {
  it("counts applied labels per category", () => {
    const batchId = seedBatch()
    const a = seedTx(batchId)
    const b = seedTx(batchId)

    const claimed = new Map([
      [a, 1],
      [b, 1],
    ])
    // claim first
    const rows = db.select({ id: transactions.id }).from(transactions).all()
    void rows
    // simulate claim attempts (claimLabelRows covers this in worker tests)
    db.transaction((tx) => {
      for (const id of [a, b]) {
        tx.update(transactions)
          .set({ labelAttempts: 1 })
          .where(eq(transactions.id, id))
          .run()
      }
    })

    applyLabelResults(
      [
        { id: a, label: "Miete" },
        { id: b, label: "Miete" },
      ],
      claimed
    )

    const cat = db.select().from(categories).all()[0]
    expect(cat.name).toBe("Miete")
    expect(cat.usageCount).toBe(2)
  })
})

describe("resetTransactionsForLabelDeletion", () => {
  it("resets transactions to pending and re-points completed batches", () => {
    const batchId = seedBatch("completed")
    const a = seedTx(batchId, { labelStatus: "labeled" })

    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, a))
      .run()

    const affected = resetTransactionsForLabelDeletion(catId)

    expect(affected).toEqual([a])
    const row = getTx(a)!
    expect(row.categoryId).toBeNull()
    expect(row.labelStatus).toBe("pending")
    expect(row.labelAttempts).toBe(0)
  })

  it("re-points only completed batches to labeling", () => {
    const completed = seedBatch("completed")
    const failed = seedBatch("failed")
    const a = seedTx(completed)
    const b = seedTx(failed)

    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, a))
      .run()
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, b))
      .run()

    resetTransactionsForLabelDeletion(catId)

    expect(getBatch(completed)!.status).toBe("labeling")
    expect(getBatch(failed)!.status).toBe("failed")
  })

  it("does not re-point a completed batch for a non-booked row", () => {
    const batchId = seedBatch("completed")
    const pendingTx = seedTx(batchId, {
      status: "Nicht gebucht",
      labelStatus: "labeled",
    })
    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, pendingTx))
      .run()

    resetTransactionsForLabelDeletion(catId)

    // The row is still uncategorized, but the worker cannot label it, so the
    // batch must not enter a labeling run that would complete again.
    expect(getTx(pendingTx)!.categoryId).toBeNull()
    expect(getBatch(batchId)!.status).toBe("completed")
  })

  it("does not re-point another user's batch through a cross-user row link", () => {
    const otherUser = db
      .insert(users)
      .values({
        issuer: "https://issuer.example.com",
        subject: "other-user",
        name: "Other",
        email: "other@example.com",
      })
      .returning()
      .get().id
    const otherAccount = db
      .insert(accounts)
      .values({
        userId: otherUser,
        iban: "DE02120300000000202055",
        name: "Other",
      })
      .returning()
      .get().id
    db.insert(importBatches)
      .values({
        id: "foreign-batch",
        userId: otherUser,
        accountId: otherAccount,
        fileName: "foreign.csv",
        status: "completed",
      })
      .run()
    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    // Corrupt link: another identity's row carries this user's category id.
    const foreignTx = `tx-${crypto.randomUUID()}`
    db.insert(transactions)
      .values({
        id: foreignTx,
        userId: otherUser,
        accountId: otherAccount,
        batchId: "foreign-batch",
        bookingDate: "2026-02-03",
        status: "Gebucht",
        type: "Ausgang",
        amountCents: -100,
        sourceHash: `hash-${foreignTx}`,
        labelStatus: "labeled",
        categoryId: catId,
      })
      .run()

    resetTransactionsForLabelDeletion(catId, undefined, userId)

    // FK safety still resets the row, but its foreign batch stays terminal.
    expect(getTx(foreignTx)!.categoryId).toBeNull()
    expect(getBatch("foreign-batch")!.status).toBe("completed")
    expect(getBatch("foreign-batch")!.labelsTotal).toBe(0)
  })

  it("runs inside the caller's transaction when passed (atomic delete path)", () => {
    const batchId = seedBatch("completed")
    const a = seedTx(batchId, { labelStatus: "labeled" })

    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, a))
      .run()

    // mirrors the DELETE route: reset + category delete commit atomically
    db.transaction((tx) => {
      const affected = resetTransactionsForLabelDeletion(catId, tx)
      expect(affected).toEqual([a])
      tx.delete(categories).where(eq(categories.id, catId)).run()
    })

    expect(getTx(a)!.categoryId).toBeNull()
    expect(getTx(a)!.labelStatus).toBe("pending")
    expect(getBatch(batchId)!.status).toBe("labeling")
    expect(db.select().from(categories).all()).toHaveLength(0)
  })

  it("rolls back reset + delete together when the delete fails", () => {
    const batchId = seedBatch("completed")
    const a = seedTx(batchId, { labelStatus: "labeled" })

    const catId = db
      .insert(categories)
      .values({ userId, name: "Alt", nameKey: "alt", language: "de" })
      .returning()
      .get().id
    db.update(transactions)
      .set({ categoryId: catId })
      .where(eq(transactions.id, a))
      .run()

    // block the category delete → the whole transaction must roll back,
    // leaving the transaction attached to the label (FK window closed)
    expect(() =>
      db.transaction((tx) => {
        resetTransactionsForLabelDeletion(catId, tx)
        tx.delete(categories).where(eq(categories.id, catId)).run()
        // simulate a racing write that makes the delete impossible
        tx.insert(transactions)
          .values({
            id: "fk-blocker",
            userId,
            accountId,
            batchId,
            bookingDate: "2026-02-03",
            status: "Gebucht",
            type: "Ausgang",
            amountCents: -1,
            sourceHash: "hash-fk-blocker",
            categoryId: catId,
          })
          .run()
      })
    ).toThrow(/FOREIGN KEY/)

    const row = getTx(a)!
    expect(row.categoryId).toBe(catId)
    expect(row.labelStatus).toBe("labeled")
    expect(db.select().from(categories).all()).toHaveLength(1)
  })
})

describe("delete cascade", () => {
  it("deleting a category cascades its rules", () => {
    const catId = db
      .insert(categories)
      .values({ userId, name: "X", nameKey: "x", language: "de" })
      .returning()
      .get().id
    db.insert(labelRules)
      .values({
        userId,
        labelId: catId,
        payer: "Max Mustermann",
        payee: "Vermieter",
        counterpartyIban: IBAN,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run()

    db.delete(categories).where(eq(categories.id, catId)).run()

    expect(db.select().from(labelRules).all()).toHaveLength(0)
  })
})

describe("pruneOrphanCategories", () => {
  it("prunes unused llm categories but keeps manual ones and rule-referenced ones", () => {
    const unusedLlm = db
      .insert(categories)
      .values({
        userId,
        name: "UnusedLlm",
        nameKey: "unusedllm",
        language: "de",
        origin: "llm",
      })
      .returning()
      .get().id
    const manual = db
      .insert(categories)
      .values({
        userId,
        name: "Manual",
        nameKey: "manual",
        language: "de",
        origin: "manual",
      })
      .returning()
      .get().id
    const withRule = db
      .insert(categories)
      .values({
        userId,
        name: "WithRule",
        nameKey: "withrule",
        language: "de",
        origin: "llm",
      })
      .returning()
      .get().id
    db.insert(labelRules)
      .values({
        userId,
        labelId: withRule,
        payer: "Max Mustermann",
        payee: "X",
        counterpartyIban: IBAN,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run()

    expect(pruneOrphanCategories()).toBe(1)

    const remaining = db.select({ id: categories.id }).from(categories).all()
    const ids = new Set(remaining.map((r) => r.id))
    expect(ids.has(unusedLlm)).toBe(false)
    expect(ids.has(manual)).toBe(true)
    expect(ids.has(withRule)).toBe(true)
  })
})

describe("learnRule inside transaction (manual assign path)", () => {
  it("learns a rule for the counterparty of a transaction", () => {
    const batchId = seedBatch()
    const id = seedTx(batchId)
    const catId = db
      .insert(categories)
      .values({ userId, name: "Miete", nameKey: "miete", language: "de" })
      .returning()
      .get().id

    db.transaction((tx) => {
      tx.update(transactions)
        .set({ categoryId: catId, labelStatus: "labeled", labelAttempts: 0 })
        .where(eq(transactions.id, id))
        .run()
      const learned = learnRule(tx, {
        userId,
        payer: "Max Mustermann",
        payee: "Vermieter GmbH",
        counterpartyIban: IBAN,
        labelId: catId,
      })
      expect(learned).not.toBeNull()
    })

    const rules = db.select().from(labelRules).all()
    expect(rules).toHaveLength(1)
    expect(rules[0].labelId).toBe(catId)
    expect(rules[0].counterpartyIban).toBe(IBAN)
    expect(rules[0].payer).toBe("Max Mustermann")
    expect(rules[0].payee).toBe("Vermieter GmbH")
  })
})

describe("markRowsFailed preserves manual labels", () => {
  it("skips rows reset to attempts 0 (manual assignment wins)", () => {
    const batchId = seedBatch()
    const id = seedTx(batchId)

    // claim (attempts → 1), then manual assign resets attempts to 0
    db.transaction((tx) => {
      tx.update(transactions)
        .set({ labelAttempts: 1 })
        .where(eq(transactions.id, id))
        .run()
    })
    const manualCat = db
      .insert(categories)
      .values({
        userId,
        name: "Manuell",
        nameKey: "manuell",
        language: "de",
        origin: "manual",
      })
      .returning()
      .get().id
    db.transaction((tx) => {
      tx.update(transactions)
        .set({
          categoryId: manualCat,
          labelStatus: "labeled",
          labelAttempts: 0,
        })
        .where(eq(transactions.id, id))
        .run()
    })

    markRowsFailed([id], new Map([[id, 1]]))

    const row = getTx(id)!
    expect(row.labelStatus).toBe("labeled")
    expect(row.categoryId).toBe(manualCat)
  })
})

describe("normalizeCategoryKey", () => {
  it("normalizes case and whitespace", () => {
    expect(normalizeCategoryKey("  Lebensmittel   Einkauf ")).toBe(
      "lebensmittel einkauf"
    )
  })
})

describe("isValidLabelName", () => {
  it("accepts normal names within the 64-byte cap", () => {
    expect(isValidLabelName("Lebensmittel")).toBe(true)
    expect(isValidLabelName("ä".repeat(32))).toBe(true) // 64 bytes
  })

  it("rejects empty and oversized names", () => {
    expect(isValidLabelName("")).toBe(false)
    expect(isValidLabelName("x".repeat(65))).toBe(false)
    expect(isValidLabelName("ä".repeat(33))).toBe(false) // 66 bytes
  })

  it("rejects control characters (model echo could never reproduce them)", () => {
    expect(isValidLabelName("a\u0007b")).toBe(false)
    expect(isValidLabelName("a\u001Bb")).toBe(false) // ESC
    expect(isValidLabelName("a\u007Fb")).toBe(false) // DEL
    expect(isValidLabelName("a\nb")).toBe(false)
    expect(isValidLabelName("a\tb")).toBe(false)
  })

  it("accepts single < > / characters (survive sanitizeField unchanged)", () => {
    expect(isValidLabelName("a<b>c")).toBe(true)
    expect(isValidLabelName("X / Y")).toBe(true)
    expect(isValidLabelName("index 0")).toBe(true)
  })

  it("rejects names sanitizeField would rewrite (prompt round-trip)", () => {
    // the suggestions list joins with " | " — a pipe would render as a
    // separator and split the label into two suggestions
    expect(isValidLabelName("Miete | Nebenkosten")).toBe(false)
    // << >> are field delimiters in the rendered prompt
    expect(isValidLabelName("a<<b")).toBe(false)
    expect(isValidLabelName("a>>b")).toBe(false)
    expect(isValidLabelName("a<<<b")).toBe(false)
    // index= would render as a field key
    expect(isValidLabelName("index=0")).toBe(false)
  })
})

describe("completeDrainedBatches", () => {
  it("completes a labeling batch with no claimable rows and prunes", () => {
    seedBatch()
    expect(completeDrainedBatches(5)).toBe(1)
  })
})

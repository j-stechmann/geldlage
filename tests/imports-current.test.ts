import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { NextRequest } from "next/server"
import type { Db } from "@/lib/db"
import { accounts, importBatches, transactions } from "@/lib/db/schema"
import { GET as getCurrentImport } from "@/app/api/imports/current/route"
import { GET as getHistory } from "@/app/api/imports/history/route"
import { importStorageNamespace } from "@/lib/auth/import-storage-namespace"
import {
  authedRequest,
  seedUser,
  setupTestDb,
  TEST_ISSUER,
  TEST_SUBJECT,
  TEST_SUBJECT_2,
} from "./helpers"

const storageIdA = importStorageNamespace({
  iss: TEST_ISSUER,
  sub: TEST_SUBJECT,
})
const storageIdB = importStorageNamespace({
  iss: TEST_ISSUER,
  sub: TEST_SUBJECT_2,
})

let db: Db
let userA: number
let userB: number

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-02-01T23:30:00.000Z"))
  ;({ db, userId: userA } = setupTestDb())
  userB = seedUser(db, "user-2")
})

afterEach(() => {
  vi.useRealTimers()
})

function seedBatch(
  userId: number,
  id: string,
  status: string,
  createdAt: string,
  updatedAt: string = createdAt,
  completedAt: string | null = null
) {
  db.insert(importBatches)
    .values({
      id,
      userId,
      fileName: `${id}.csv`,
      status,
      createdAt,
      updatedAt,
      // A completed row is written with its completion epoch by the pipeline;
      // failed/active fixtures correctly leave it unset unless a test needs a
      // re-pointed run (an active status with a previous epoch).
      completedAt: completedAt ?? (status === "completed" ? updatedAt : null),
    })
    .run()
  return id
}

function seedBatchTransactions(
  userId: number,
  batchId: string,
  statuses: Array<"labeled" | "failed" | "pending">
) {
  const accountId = db
    .insert(accounts)
    .values({ userId, iban: `DE-${batchId}`, name: "Girokonto" })
    .returning()
    .get().id
  statuses.forEach((labelStatus, index) => {
    db.insert(transactions)
      .values({
        id: `${batchId}-tx-${index}`,
        userId,
        accountId,
        batchId,
        bookingDate: "2026-02-01",
        status: "Gebucht",
        type: "Eingang",
        amountCents: 100,
        labelStatus,
        sourceHash: `h-${batchId}-${index}`,
      })
      .run()
  })
}

describe("GET /api/imports/current", () => {
  it("requires a session", async () => {
    const res = await getCurrentImport(
      new NextRequest(new Request("http://test/api/imports/current"))
    )
    expect(res.status).toBe(401)
  })

  it("rejects a stale session whose uid now belongs to another identity", async () => {
    // A fresh-start wipe can recycle uid=1 while an old stateless cookie still
    // verifies. The durable identity pair must own that uid.
    const res = await getCurrentImport(
      await authedRequest(
        "http://test/api/imports/current",
        userB,
        {},
        TEST_SUBJECT
      )
    )
    expect(res.status).toBe(401)
  })

  it("rejects a recycled uid even when the old uid still exists", async () => {
    // The real fresh-start case: a cookie carries the old numeric uid (userA)
    // with the surviving identity pair of the new owner (userB). userA still
    // exists in this fixture, so only the uid↔identity ownership check can
    // reject it.
    const res = await getCurrentImport(
      await authedRequest(
        "http://test/api/imports/current",
        userA,
        {},
        TEST_SUBJECT_2
      )
    )
    expect(res.status).toBe(401)
  })

  it("rejects a stale session on the history read too", async () => {
    const res = await getHistory(
      await authedRequest(
        "http://test/api/imports/history",
        userB,
        {},
        TEST_SUBJECT
      )
    )
    expect(res.status).toBe(401)
  })

  it("returns the session storage namespace and empties when the user has no batches", async () => {
    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      storageId: storageIdA,
      active: null,
      recentOutcomes: [],
    })
  })

  it("returns the newest active batch with live counters and the recent terminal outcomes", async () => {
    seedBatch(
      userA,
      "old-labeling",
      "labeling",
      "2026-02-01T10:00:00.000Z",
      "2026-02-01T12:00:00.000Z",
      "2026-02-01T09:00:00.000Z"
    )
    seedBatchTransactions(userA, "old-labeling", [
      "labeled",
      "failed",
      "pending",
    ])
    seedBatch(userA, "new-failed", "failed", "2026-02-01T11:00:00.000Z")
    seedBatchTransactions(userA, "new-failed", ["labeled", "failed"])

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.storageId).toBe(storageIdA)
    expect(body.active.id).toBe("old-labeling")
    expect(body.active.userId).toBe(userA)
    expect(body.active.completedAt).toBe("2026-02-01T09:00:00.000Z")
    expect(body.active.labelsTotal).toBe(3)
    expect(body.active.labelsDone).toBe(1)
    expect(body.active.labelsFailed).toBe(1)
    expect(body.recentOutcomes[0].id).toBe("new-failed")
    expect(body.recentOutcomes[0].completedAt).toBeNull()
    expect(body.recentOutcomes[0].labelsTotal).toBe(2)
    expect(body.recentOutcomes[0].labelsDone).toBe(1)
    expect(body.recentOutcomes[0].labelsFailed).toBe(1)
  })

  it("still reports older terminal outcomes when the newest batch is active", async () => {
    seedBatch(userA, "old-failed", "failed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "new-parsing", "parsing", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("new-parsing")
    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "old-failed",
    ])
  })

  it("restores an active batch older than the terminal outcome window", async () => {
    // The feature deliberately has no age cutoff for active batches: a stuck
    // labeling run from weeks ago must still restore the pill.
    seedBatch(
      userA,
      "stuck-labeling",
      "labeling",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z"
    )

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("stuck-labeling")
    expect(body.recentOutcomes).toEqual([])
  })

  it("picks the newest active batch by creation time", async () => {
    seedBatch(userA, "older-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "newer-parsing", "parsing", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("newer-parsing")
  })

  it("breaks creation-time ties deterministically for the active batch", async () => {
    seedBatch(userA, "tie-a", "labeling", "2026-02-01T11:00:00.000Z")
    seedBatch(userA, "tie-b", "parsing", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    // Same millisecond: `id DESC` keeps the choice stable across requests.
    expect(body.active.id).toBe("tie-b")
  })

  it("breaks terminal timestamp ties deterministically", async () => {
    seedBatch(userA, "tie-a", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "tie-b", "failed", "2026-02-01T10:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "tie-b",
      "tie-a",
    ])
  })

  it("excludes active statuses from the terminal window", async () => {
    seedBatch(userA, "done", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "running", "importing", "2026-02-01T11:00:00.000Z")
    seedBatch(userA, "queued", "parsing", "2026-02-01T12:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "done",
    ])
  })

  it("orders terminal outcomes newest first", async () => {
    seedBatch(userA, "middle", "completed", "2026-02-01T11:00:00.000Z")
    seedBatch(userA, "oldest", "failed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "newest", "completed", "2026-02-01T12:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "newest",
      "middle",
      "oldest",
    ])
  })

  it("orders terminal outcomes by when they became final, not by creation", async () => {
    // The later-created batch finished first; ordering must follow updatedAt,
    // while both rows stay realistic (createdAt <= updatedAt).
    seedBatch(
      userA,
      "created-earlier-finished-later",
      "completed",
      "2026-02-01T09:00:00.000Z",
      "2026-02-01T12:00:00.000Z"
    )
    seedBatch(
      userA,
      "created-later-finished-earlier",
      "failed",
      "2026-02-01T10:00:00.000Z",
      "2026-02-01T11:00:00.000Z"
    )

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "created-earlier-finished-later",
      "created-later-finished-earlier",
    ])
  })

  it("includes an outcome exactly at the 24 h boundary and excludes older ones", async () => {
    // Fake now is 2026-02-01T23:30:00.000Z; `gte` makes the boundary inclusive.
    seedBatch(
      userA,
      "at-boundary",
      "completed",
      "2026-01-31T10:00:00.000Z",
      "2026-01-31T23:30:00.000Z"
    )
    seedBatch(
      userA,
      "one-ms-too-old",
      "failed",
      "2026-01-31T10:00:00.000Z",
      "2026-01-31T23:29:59.999Z"
    )

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "at-boundary",
    ])
  })

  it("filters outcomes by when they became final, not by creation time", async () => {
    // A row created before the 24 h cutoff but finished inside it must be
    // included; a row whose whole lifetime predates the cutoff is excluded.
    // (`updatedAt` is never allowed to precede `createdAt`, so the old fixture
    // that finished before it was created was not a reachable state.)
    seedBatch(
      userA,
      "old-created-recent-outcome",
      "failed",
      "2026-01-15T10:00:00.000Z",
      "2026-02-01T10:00:00.000Z"
    )
    seedBatch(
      userA,
      "old-created-stale-outcome",
      "completed",
      "2026-01-20T10:00:00.000Z",
      "2026-01-25T10:00:00.000Z"
    )

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "old-created-recent-outcome",
    ])
  })

  it("limits the terminal window to the newest 10", async () => {
    for (let i = 0; i < 12; i++) {
      const hour = String(i).padStart(2, "0")
      seedBatch(
        userA,
        `batch-${hour}`,
        i % 2 === 0 ? "completed" : "failed",
        `2026-02-01T${hour}:00:00.000Z`
      )
    }

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    const ids = body.recentOutcomes.map((b: { id: string }) => b.id)
    expect(ids).toHaveLength(10)
    expect(ids[0]).toBe("batch-11")
    expect(ids[9]).toBe("batch-02")
  })

  it("scopes both reads to the session user", async () => {
    seedBatch(userA, "a-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.storageId).toBe(storageIdA)
    expect(body.active.id).toBe("a-labeling")
    expect(body.recentOutcomes).toEqual([])

    // A different identity gets a different browser-storage namespace even
    // though both sessions are valid; the namespace is never the DB id.
    const other = await getCurrentImport(
      await authedRequest(
        "http://test/api/imports/current",
        userB,
        {},
        TEST_SUBJECT_2
      )
    )
    const otherBody = await other.json()
    expect(otherBody.storageId).toBe(storageIdB)
    expect(otherBody.storageId).not.toBe(body.storageId)
    expect(otherBody.active).toBeNull()
    expect(otherBody.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "b-failed",
    ])
  })

  it("scopes the terminal read to the session user", async () => {
    seedBatch(userA, "a-completed", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active).toBeNull()
    expect(body.recentOutcomes.map((b: { id: string }) => b.id)).toEqual([
      "a-completed",
    ])
  })

  it("scopes the browser namespace by issuer and subject", () => {
    expect(
      importStorageNamespace({ iss: TEST_ISSUER, sub: TEST_SUBJECT })
    ).toBe(storageIdA)
    expect(
      importStorageNamespace({
        iss: "https://other.example.com",
        sub: TEST_SUBJECT,
      })
    ).not.toBe(storageIdA)
    expect(
      importStorageNamespace({ iss: TEST_ISSUER, sub: "other-subject" })
    ).not.toBe(storageIdA)
    // The pair is encoded unambiguously, so an issuer/subject that swallows a
    // delimiter-like character cannot alias another identity's namespace.
    expect(importStorageNamespace({ iss: "https://a\nb", sub: "c" })).not.toBe(
      importStorageNamespace({ iss: "https://a", sub: "b\nc" })
    )
    expect(storageIdA).toMatch(/^[0-9a-f]{32}$/)
  })

  it("keeps an old active batch in history beyond the 50 newest rows", async () => {
    seedBatch(
      userA,
      "stuck-labeling",
      "labeling",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z"
    )
    for (let i = 0; i < 51; i++) {
      seedBatch(
        userA,
        `recent-${String(i).padStart(2, "0")}`,
        "completed",
        `2026-02-01T12:${String(i).padStart(2, "0")}:00.000Z`
      )
    }

    const res = await getHistory(
      await authedRequest("http://test/api/imports/history", userA)
    )
    const body = await res.json()

    expect(body.batches.map((b: { id: string }) => b.id)).toContain(
      "stuck-labeling"
    )
    // The newest 50 rows plus the active run the bootstrap cannot return (a
    // newer active batch wins there).
    expect(body.batches).toHaveLength(51)
  })

  it("keeps the oldest stuck run when more than 50 batches are active", async () => {
    seedBatch(
      userA,
      "oldest-stuck",
      "labeling",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z"
    )
    for (let i = 0; i < 51; i++) {
      seedBatch(
        userA,
        `active-${String(i).padStart(2, "0")}`,
        "labeling",
        `2026-02-01T12:${String(i).padStart(2, "0")}:00.000Z`
      )
    }

    const res = await getHistory(
      await authedRequest("http://test/api/imports/history", userA)
    )
    const body = await res.json()

    expect(body.batches.map((b: { id: string }) => b.id)).toContain(
      "oldest-stuck"
    )
    expect(body.batches).toHaveLength(52)
  })

  it("keeps both ends of a large active set beyond the newest rows", async () => {
    // 60 active runs plus 50 newer terminal rows: the recent window holds only
    // terminal rows, so both active queries contribute. Oldest 50 + newest 50
    // overlap enough to cover all 60 here.
    for (let i = 0; i < 60; i++) {
      seedBatch(
        userA,
        `active-${String(i).padStart(2, "0")}`,
        "labeling",
        `2026-01-01T10:${String(i).padStart(2, "0")}:00.000Z`
      )
    }
    for (let i = 0; i < 50; i++) {
      seedBatch(
        userA,
        `done-${String(i).padStart(2, "0")}`,
        "completed",
        `2026-02-01T12:${String(i).padStart(2, "0")}:00.000Z`
      )
    }

    const res = await getHistory(
      await authedRequest("http://test/api/imports/history", userA)
    )
    const body = await res.json()
    const ids = new Set(body.batches.map((b: { id: string }) => b.id))

    expect(body.batches).toHaveLength(110)
    for (let i = 0; i < 60; i++) {
      expect(ids).toContain(`active-${String(i).padStart(2, "0")}`)
    }
  })

  it("breaks history creation-time ties deterministically", async () => {
    seedBatch(userA, "tie-a", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "tie-b", "failed", "2026-02-01T10:00:00.000Z")

    const res = await getHistory(
      await authedRequest("http://test/api/imports/history", userA)
    )
    const body = await res.json()

    // Same millisecond: `id DESC` keeps the page order stable across polls.
    expect(body.batches.map((b: { id: string }) => b.id)).toEqual([
      "tie-b",
      "tie-a",
    ])
  })

  it("decorates the history payload with live counters and the full row", async () => {
    seedBatch(
      userA,
      "history-batch",
      "completed",
      "2026-02-01T10:00:00.000Z",
      "2026-02-01T11:00:00.000Z",
      "2026-02-01T11:00:00.000Z"
    )
    seedBatchTransactions(userA, "history-batch", [
      "labeled",
      "failed",
      "pending",
    ])

    const res = await getHistory(
      await authedRequest("http://test/api/imports/history", userA)
    )
    const body = await res.json()

    expect(body.batches).toHaveLength(1)
    expect(body.batches[0]).toMatchObject({
      id: "history-batch",
      userId: userA,
      completedAt: "2026-02-01T11:00:00.000Z",
      labelsTotal: 3,
      labelsDone: 1,
      labelsFailed: 1,
    })
  })
})

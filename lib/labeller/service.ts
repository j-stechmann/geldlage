import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm"
import { monotonicCompletedAtSql } from "@/lib/import/epoch"
import { getDb, type Db, type DbTx } from "@/lib/db"
import { categories, importBatches, transactions } from "@/lib/db/schema"
import type { LabelResult } from "@/lib/llm/client"
import { sanitizeField } from "@/lib/llm/prompt"
import { pickCategoryColor } from "@/lib/category-colors"

/**
 * Pick a not-yet-used color from the categories table (inside tx).
 */
function nextCategoryColor(tx: DbTx): string {
  const rows = tx.select({ color: categories.color }).from(categories).all()
  return pickCategoryColor(
    rows.map((r) => r.color).filter((c): c is string => c !== null)
  )
}

/**
 * Resolve-or-create a category by name and bump its usageCount.
 * The single choke point for category writes (LLM apply + manual assign).
 * Runs inside the caller's transaction. Returns the category id.
 * Categories are per-user (ADR-0032): the nameKey namespace is scoped by
 * the owning user, colors stay globally unique.
 */
export function resolveAndUseCategory(
  tx: DbTx,
  userId: number,
  name: string
): number | null {
  const nameKey = normalizeCategoryKey(name)
  let cat = tx
    .select({ id: categories.id })
    .from(categories)
    .where(and(eq(categories.userId, userId), eq(categories.nameKey, nameKey)))
    .get()
  if (!cat) {
    const inserted = tx
      .insert(categories)
      .values({
        userId,
        name: name.trim(),
        nameKey,
        language: "de",
        origin: "llm",
        usageCount: 0,
        color: nextCategoryColor(tx),
      })
      .onConflictDoNothing()
      .returning({ id: categories.id })
      .get()
    cat =
      inserted ??
      tx
        .select({ id: categories.id })
        .from(categories)
        .where(
          and(eq(categories.userId, userId), eq(categories.nameKey, nameKey))
        )
        .get()
  }
  if (!cat) return null
  tx.update(categories)
    .set({ usageCount: sql`${categories.usageCount} + 1` })
    .where(eq(categories.id, cat.id))
    .run()
  return cat.id
}

/**
 * Persist label results: upsert categories (usageCount++), mark rows labeled.
 * Must run inside one transaction so a chunk is all-or-nothing.
 * `claimedAttempts` maps row id → label_attempts captured at claim time;
 * a row whose attempts changed since then was reset by a concurrent
 * fuzzy-update, retry run, or manual assignment and is skipped (its label
 * would be stale — the manual label wins over in-flight LLM results).
 * Returns the batch ids affected (for drain-check / progress reads).
 */
export function applyLabelResults(
  results: LabelResult[],
  claimedAttempts: Map<string, number>
): string[] {
  const db = getDb()
  const batchIds = new Set<string>()

  db.transaction((tx) => {
    for (const result of results) {
      const row = tx
        .select({
          batchId: transactions.batchId,
          labelAttempts: transactions.labelAttempts,
          userId: transactions.userId,
        })
        .from(transactions)
        .where(eq(transactions.id, result.id))
        .get()
      if (!row) continue
      if (row.labelAttempts !== claimedAttempts.get(result.id)) continue
      if (row.batchId) batchIds.add(row.batchId)

      const catId = resolveAndUseCategory(tx, row.userId, result.label)
      if (!catId) continue
      tx.update(transactions)
        .set({
          categoryId: catId,
          labelStatus: "labeled",
          labelAttempts: 0,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(transactions.id, result.id))
        .run()
    }
  })

  return [...batchIds]
}

/**
 * Mark claimed rows as failed (chunk error path or empty model output);
 * attempts stay incremented. Rows that a previously-applied chunk already
 * labeled are excluded so a later chunk failure cannot flip them back to
 * failed (they'd be re-claimed and re-sent to the LLM, wasting calls and
 * temporarily showing no category).
 * Rows whose attempts changed since claim were reset by a concurrent
 * fuzzy-update or retry run — left untouched so their fresh content gets
 * labeled instead of being failed without ever being attempted.
 */
export function markRowsFailed(
  ids: string[],
  claimedAttempts: Map<string, number>
): void {
  if (ids.length === 0) return
  const db = getDb()
  db.transaction((tx) => {
    for (const id of ids) {
      const row = tx
        .select({
          labelStatus: transactions.labelStatus,
          labelAttempts: transactions.labelAttempts,
        })
        .from(transactions)
        .where(eq(transactions.id, id))
        .get()
      if (!row) continue
      if (row.labelStatus === "labeled") continue
      if (row.labelAttempts !== claimedAttempts.get(id)) continue
      tx.update(transactions)
        .set({ labelStatus: "failed", updatedAt: new Date().toISOString() })
        .where(eq(transactions.id, id))
        .run()
    }
  })
}

/** upsert helper shared with pipeline; normalizes label names */
export function normalizeCategoryKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ")
}

const textEncoder = new TextEncoder()

/**
 * Manual label names must be non-empty, at most 64 UTF-8 bytes, free of
 * control characters, and must survive sanitizeField (the prompt renderer)
 * unchanged. sanitizeLabel strips controls and neutralizes markers from
 * model output, and sanitizeField rewrites `|`/`<<`/`>>`/`index=` in the
 * suggestions list — so a stored name containing one could never normalize
 * back to its own nameKey and would instead create a phantom duplicate
 * category on every reuse ("Miete | Nebenkosten" renders as
 * "Miete / Nebenkosten"). Such names are rejected outright rather than
 * silently rewritten. The round-trip check subsumes the marker list, so it
 * cannot drift if sanitizeField's rewrite set ever changes.
 */
export function isValidLabelName(name: string): boolean {
  if (name.length === 0 || textEncoder.encode(name).length > 64) return false
  for (const c of name) {
    const code = c.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  return sanitizeField(name) === name
}

/**
 * A batch in 'labeling' is complete when it owns no labelable pending rows.
 * 'Gebucht' filter prevents deadlock for batches whose rows are all
 * 'Nicht gebucht' (never labelable). 'failed' rows never block; they are
 * retried via the retry endpoint or picked up on their next claimable tick.
 * Pending rows that exhausted their attempts also don't block: they are
 * unclaimable forever (claim filters attempts < cap) and would wedge the
 * batch otherwise — the retry endpoint can revive them with a fresh budget.
 */
export function completeDrainedBatches(maxAttempts: number): number {
  const db = getDb()
  const now = new Date().toISOString()
  const done = db
    .update(importBatches)
    .set({
      status: "completed",
      completedAt: monotonicCompletedAtSql(now),
      updatedAt: monotonicCompletedAtSql(now),
    })
    .where(
      sql`
      status = 'labeling' AND NOT EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.batch_id = import_batches.id
          AND t.status = 'Gebucht'
          AND t.label_status = 'pending'
          AND t.label_attempts < ${maxAttempts}
      )
    `
    )
    .returning({ id: importBatches.id })
    .all()
  if (done.length > 0) pruneOrphanCategories()
  return done.length
}

/**
 * Prune categories that no transaction references AND that carry no learned
 * rules — and only LLM-invented ones. Manual labels and any label still
 * referenced by a learned rule survive so user intent and suggestion
 * history are never silently destroyed.
 */
export function pruneOrphanCategories(): number {
  const db = getDb()
  const result = db.run(
    `DELETE FROM categories
     WHERE origin = 'llm'
       AND id NOT IN (SELECT DISTINCT category_id FROM transactions WHERE category_id IS NOT NULL)
       AND id NOT IN (SELECT DISTINCT label_id FROM label_rules)`
  )
  return result.changes
}

/**
 * Batch owns pending 'Gebucht' rows the worker can claim. Used by the
 * pipeline right after insert/update (fresh rows always have attempts 0),
 * so no attempts filter is needed here. A false positive is harmless: the
 * batch transiently sits in 'labeling' until the next drain tick completes it.
 */
export function hasLabelableRows(batchId: string): boolean {
  const db = getDb()
  const row = db
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      sql`${transactions.batchId} = ${batchId}
        AND ${transactions.status} = 'Gebucht'
        AND ${transactions.labelStatus} = 'pending'`
    )
    .limit(1)
    .get()
  return row !== undefined
}

/**
 * Resets every transaction currently carrying `categoryId` to unlabeled so
 * the label worker re-labels them after the label is deleted. Also re-points
 * completed owning batches to 'labeling' (only 'completed' — parsing/
 * importing/failed keep their stage semantics) and refreshes their stale
 * labels_total. Returns the affected transaction ids.
 * Passing `existingTx` runs the reset inside that caller's transaction so the
 * reset and the subsequent category delete commit atomically (the DELETE
 * route wraps both to avoid a FK window for concurrent LLM applies).
 */
export function resetTransactionsForLabelDeletion(
  categoryId: number,
  existingTx?: DbTx,
  userId?: number
): string[] {
  const db = getDb()
  const handle = existingTx ?? db
  const affected = handle
    .select({
      id: transactions.id,
      batchId: transactions.batchId,
      status: transactions.status,
    })
    .from(transactions)
    .where(eq(transactions.categoryId, categoryId))
    .all()

  const run = (tx: DbTx) => {
    const batchIds = new Set<string>()
    for (const row of affected) {
      tx.update(transactions)
        .set({
          categoryId: null,
          labelStatus: "pending",
          labelAttempts: 0,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(transactions.id, row.id))
        .run()
      // Only booked rows are labelable; a label on a Nicht gebucht row must
      // not re-point a completed batch into a labeling run the worker can
      // drain immediately (which would emit a spurious second completion).
      if (row.batchId && row.status === "Gebucht") batchIds.add(row.batchId)
    }
    if (batchIds.size > 0) {
      const now = new Date().toISOString()
      tx.update(importBatches)
        .set({
          status: "labeling",
          labelsTotal: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht')`,
          labelsDone: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht' AND t.label_status = 'labeled')`,
          labelsFailed: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht' AND t.label_status = 'failed')`,
          updatedAt: now,
        })
        .where(
          and(
            inArray(importBatches.id, [...batchIds]),
            eq(importBatches.status, "completed"),
            // Defense in depth: the reset rows are FK-driven, but only the
            // acting user's batches may be re-pointed by this mutation.
            userId === undefined ? undefined : eq(importBatches.userId, userId)
          )
        )
        .run()
    }
  }

  if (existingTx) {
    run(existingTx)
  } else {
    db.transaction(run)
  }

  return affected.map((r) => r.id)
}

/**
 * Finds transactions matching a learned rule exactly: payer, payee and
 * counterparty IBAN must all equal the rule's values (rule values are never
 * null/empty; SQL `=` on the transaction columns also excludes NULLs there).
 * Scoped to the rule owner's rows (ADR-0032 user isolation). Only 'Gebucht'
 * rows are returned: the worker never claims anything else, so including
 * 'Nicht gebucht' rows would only inflate counts. With `excludeLabelId`,
 * rows already pointing at that label are skipped (any label_status):
 * re-applying a rule must neither rewrite them nor re-queue them for a
 * redundant LLM call — apply is for switching rows to the rule's label, not
 * for refreshing it.
 */
export function findRuleMatches(
  db: Db | DbTx,
  userId: number,
  payer: string,
  payee: string,
  counterpartyIban: string,
  excludeLabelId?: number
): Array<{ id: string; batchId: string | null }> {
  const candidates = db
    .select({
      id: transactions.id,
      batchId: transactions.batchId,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.status, "Gebucht"),
        eq(transactions.payer, payer),
        eq(transactions.payee, payee),
        eq(transactions.counterpartyIban, counterpartyIban),
        excludeLabelId === undefined
          ? undefined
          : or(
              isNull(transactions.categoryId),
              ne(transactions.categoryId, excludeLabelId)
            )!
      )
    )
    .all()
  return candidates
}

/**
 * Applies a label rule to existing data (email-filter style): every matching
 * 'Gebucht' transaction is pointed at the rule's label and reset to pending
 * so the label worker re-labels it via the LLM — the rule is injected as a
 * suggestion and the model confirms the final label. Setting categoryId
 * immediately shows the rule's label in the UI while the row is pending.
 * Also re-points completed owning batches to 'labeling' and refreshes their
 * stale labels_total (same bookkeeping as label-deletion reset; done/failed
 * counters are computed on read and self-heal). The match read runs inside
 * the transaction so the reported count matches the rows actually updated
 * (concurrent deletes can't sneak between read and write) and rows already
 * carrying the rule's label are left untouched instead of re-queued.
 * Returns null if the label was deleted concurrently (nothing written).
 */
export function applyRuleToTransactions(
  userId: number,
  payer: string,
  payee: string,
  counterpartyIban: string,
  labelId: number
): string[] | null {
  const db = getDb()

  let applied: string[] = []
  let labelMissing = false
  const run = (tx: DbTx) => {
    // Re-check the label inside the transaction: a concurrent label delete
    // would otherwise make the per-row updates fail on the category FK.
    const label = tx
      .select({ id: categories.id, userId: categories.userId })
      .from(categories)
      .where(and(eq(categories.id, labelId), eq(categories.userId, userId)))
      .get()
    if (!label) {
      labelMissing = true
      return
    }

    const matched = findRuleMatches(
      tx,
      label.userId,
      payer,
      payee,
      counterpartyIban,
      labelId
    )
    const batchIds = new Set<string>()
    const now = new Date().toISOString()
    for (const row of matched) {
      tx.update(transactions)
        .set({
          categoryId: labelId,
          labelStatus: "pending",
          labelAttempts: 0,
          updatedAt: now,
        })
        .where(eq(transactions.id, row.id))
        .run()
      if (row.batchId) batchIds.add(row.batchId)
    }
    if (batchIds.size > 0) {
      tx.update(importBatches)
        .set({
          status: "labeling",
          labelsTotal: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht')`,
          labelsDone: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht' AND t.label_status = 'labeled')`,
          labelsFailed: sql`(SELECT COUNT(*) FROM transactions t WHERE t.batch_id = import_batches.id AND t.status = 'Gebucht' AND t.label_status = 'failed')`,
          updatedAt: now,
        })
        .where(
          and(
            inArray(importBatches.id, [...batchIds]),
            eq(importBatches.status, "completed"),
            // Defense in depth: the matched rows are user-scoped, but do not
            // re-point a batch that (via corrupt data) belongs to someone else.
            eq(importBatches.userId, userId)
          )
        )
        .run()
    }
    applied = matched.map((r) => r.id)
  }
  db.transaction(run)

  return labelMissing ? null : applied
}

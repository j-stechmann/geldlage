/**
 * Server-only live label-counter reads (drizzle + `lib/db`). Only route
 * handlers and their tests may import this module; the client uses the
 * counters already carried by the import wire rows (enforced by
 * `tests/import-storage-boundary.test.ts`).
 */
import { and, eq, inArray, sql } from "drizzle-orm"
import { getDb } from "@/lib/db"
import { transactions } from "@/lib/db/schema"
import type { ImportBatch } from "@/lib/db/schema"

export interface LabelCounters {
  labelsTotal: number
  labelsDone: number
  labelsFailed: number
}

const ZERO_COUNTERS: LabelCounters = Object.freeze({
  labelsTotal: 0,
  labelsDone: 0,
  labelsFailed: 0,
})

/**
 * Compute label progress for several batches in one grouped read from live
 * row ownership (re-pointed rows and background relabels never drift the
 * counters). A page-load bootstrap decorates its whole window with a single
 * aggregate instead of N+1 scans.
 */
export function computeLabelCountersFor(
  batchIds: readonly string[]
): Map<string, LabelCounters> {
  const counters = new Map<string, LabelCounters>()
  const uniqueIds = [...new Set(batchIds)]
  for (const id of uniqueIds) counters.set(id, ZERO_COUNTERS)
  if (uniqueIds.length === 0) return counters

  const db = getDb()
  const rows = db
    .select({
      batchId: transactions.batchId,
      total: sql<number>`count(*)`,
      done: sql<number>`count(*) filter (where ${transactions.labelStatus} = 'labeled')`,
      failed: sql<number>`count(*) filter (where ${transactions.labelStatus} = 'failed')`,
    })
    .from(transactions)
    .where(
      and(
        inArray(transactions.batchId, uniqueIds),
        eq(transactions.status, "Gebucht")
      )
    )
    .groupBy(transactions.batchId)
    .all()

  for (const row of rows) {
    if (row.batchId === null) continue
    counters.set(row.batchId, {
      labelsTotal: row.total,
      labelsDone: row.done,
      labelsFailed: row.failed,
    })
  }
  return counters
}

/**
 * Compute label progress for a batch from live row ownership, so re-pointed
 * rows (fuzzy updates) and background relabels never drift the counters.
 * Invariant: done + failed + pending('Gebucht') = total.
 */
export function computeLabelCounters(batchId: string): LabelCounters {
  return computeLabelCountersFor([batchId]).get(batchId) ?? ZERO_COUNTERS
}

export function withLabelCounters<B extends ImportBatch>(
  batch: B
): B & LabelCounters {
  return { ...batch, ...computeLabelCounters(batch.id) }
}

/** Decorate a page-load window with one grouped counter query. */
export function withLabelCountersMany<B extends ImportBatch>(
  batches: readonly B[]
): Array<B & LabelCounters> {
  const counters = computeLabelCountersFor(batches.map((batch) => batch.id))
  return batches.map((batch) => ({
    ...batch,
    ...(counters.get(batch.id) ?? ZERO_COUNTERS),
  }))
}

/**
 * Import wire contracts (ADR-0037/ADR-0039).
 *
 * Client-safe: no drizzle, no `lib/db`, no server-only imports. The import
 * progress provider and the import routes share these shapes so the
 * bootstrap/history payload cannot drift between the two sides.
 */

/** Canonical import status vocabulary (single source for every union). */
export const IMPORT_STATUSES = [
  "parsing",
  "importing",
  "labeling",
  "completed",
  "failed",
] as const

export type ImportStatus = (typeof IMPORT_STATUSES)[number]

/** In-flight stages: the bootstrap resumes the newest batch in one of these. */
export const ACTIVE_IMPORT_STATUSES = [
  "parsing",
  "importing",
  "labeling",
] as const satisfies readonly ImportStatus[]

/** Final stages: the bootstrap replays the newest ones as outcomes. */
export const TERMINAL_IMPORT_STATUSES = [
  "completed",
  "failed",
] as const satisfies readonly ImportStatus[]

/**
 * Startup recovery only touches the in-flight import job stages; `labeling`
 * is deliberately excluded so the worker can resume it (ADR-0011).
 */
export const STUCK_IMPORT_STATUSES = [
  "parsing",
  "importing",
] as const satisfies readonly ImportStatus[]

/**
 * How many completed/failed outcomes the bootstrap replays, newest first.
 * Must stay below the client's per-batch acknowledgment capacity
 * (`MAX_TRACKED_BATCHES`) so a replayed outcome is never evicted before the
 * server stops returning it.
 */
export const IMPORT_RECENT_OUTCOME_LIMIT = 10

/**
 * A batch as the import APIs serve it: the persisted row plus live label
 * counters. The stored `labels_*` columns are replaced by the live values of
 * the same keys. `status` is raw DB text rather than the closed union: the
 * table has no CHECK constraint, so a client must render an unknown value
 * instead of an empty badge (see `importStageLabel`/`importHistoryStatusLabel`).
 */
export interface ImportBatchRow {
  id: string
  userId: number
  fileName: string
  accountId: number | null
  snapshotDate: string | null
  snapshotAmountCents: number | null
  status: string
  error: string | null
  rowsTotal: number
  rowsImported: number
  rowsDuplicate: number
  rowsUpdated: number
  labelsTotal: number
  labelsDone: number
  labelsFailed: number
  createdAt: string
  updatedAt: string
  /**
   * Last completion epoch. `null` until the batch first completes; a re-pointed
   * run keeps the previous epoch, while a failure transition clears it (a
   * failed batch that is later retried can complete and get a fresh epoch).
   */
  completedAt: string | null
}

/** `GET /api/imports/current` — one-shot page-load bootstrap. */
export interface ImportBootstrapResponse {
  /**
   * Opaque per-identity namespace for browser storage, derived from the
   * OIDC issuer+subject. Never a database primary key: those are recycled
   * after a fresh-start DB wipe.
   */
  storageId: string
  /** Newest `parsing`/`importing`/`labeling` batch, if any. */
  active: ImportBatchRow | null
  /** Unacknowledged-until-proven-otherwise terminal outcomes, newest first. */
  recentOutcomes: ImportBatchRow[]
}

/**
 * `GET /api/imports/history` — newest first: the latest 50 rows plus up to
 * 50 oldest and 50 newest active batches (so both an older stuck run and a
 * newer fan-out run stay reachable).
 */
export interface ImportHistoryResponse {
  batches: ImportBatchRow[]
}

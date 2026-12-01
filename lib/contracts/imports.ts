/**
 * Import wire contracts.
 *
 * Client-safe: no drizzle, no `lib/db`, no server-only imports. The import
 * progress provider and the import routes share these shapes so the
 * bootstrap/history payload cannot drift between the two sides (ADR-0037,
 * ADR-0039).
 */

/**
 * How many completed/failed outcomes the bootstrap replays, newest first.
 * Must stay below the client's per-batch acknowledgment capacity
 * (`MAX_TRACKED_BATCHES`) so a replayed outcome is never evicted before the
 * server stops returning it.
 */
export const IMPORT_RECENT_OUTCOME_LIMIT = 10

/**
 * A batch as the import APIs serve it: the persisted row plus live label
 * counters. `status` is raw DB text rather than the closed union: the table
 * has no CHECK constraint, so a client must render an unknown value instead
 * of an empty badge (see `importStageLabel`/`importHistoryStatusLabel`).
 */
export interface ImportBatchState {
  id: string
  fileName: string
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
  /** Last completion epoch; `null` while the first run is still active. */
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
  active: ImportBatchState | null
  /** Unacknowledged-until-proven-otherwise terminal outcomes, newest first. */
  recentOutcomes: ImportBatchState[]
}

/** `GET /api/imports/history` — newest first, bounded by the route. */
export interface ImportHistoryResponse {
  batches: ImportBatchState[]
}

/**
 * Persisted import error values (client-safe domain vocabulary).
 *
 * The pipeline writes these verbatim into `import_batches.error`; the client
 * translates known values for display (see `lib/import/format.ts`).
 */
export const IMPORT_ERROR_SERVER_RESTART = "interrupted by server restart"

/**
 * Client-safe import presentation helpers.
 *
 * The canonical wire vocabulary and the active/terminal/stuck groupings live
 * in `lib/contracts/imports.ts` (the server pipeline reads only those, never
 * this presentation module). The German labels and poll decision stay here so
 * the pill, page and routes share one source. Do not import `lib/db`/drizzle
 * here.
 */
import {
  ACTIVE_IMPORT_STATUSES,
  IMPORT_STATUSES,
  STUCK_IMPORT_STATUSES,
  TERMINAL_IMPORT_STATUSES,
  type ImportStatus,
} from "@/lib/contracts/imports"

export {
  ACTIVE_IMPORT_STATUSES,
  IMPORT_STATUSES,
  STUCK_IMPORT_STATUSES,
  TERMINAL_IMPORT_STATUSES,
  type ImportStatus,
}

/**
 * Narrows untrusted API/DB status text. The schema has no CHECK constraint,
 * so this accepts `string` rather than only the known union. The sets derive
 * from the tuples above so a new stage cannot drift between them.
 */
const TERMINAL_STATUS_SET = new Set<string>(TERMINAL_IMPORT_STATUSES)
const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_IMPORT_STATUSES)

export function isTerminalImportStatus(
  status: string
): status is (typeof TERMINAL_IMPORT_STATUSES)[number] {
  return TERMINAL_STATUS_SET.has(status)
}

/**
 * Only the known active stages keep the 1 Hz poll alive. An unknown persisted
 * status must not turn into an infinite poll while rendering verbatim.
 */
export function isPollableImportStatus(status: string): boolean {
  return ACTIVE_STATUS_SET.has(status)
}

/** Base poll cadence while a known active stage is pending. */
const IMPORT_POLL_INTERVAL_MS = 1000
/**
 * Cap for the error backoff. A broken `/api/imports/[id]` (or a server that
 * keeps 5xx-ing) must not turn the 1 Hz loop into a permanent retry storm;
 * backing off to 30 s still recovers without a reload. The count resets on
 * the next successful fetch.
 */
const IMPORT_POLL_MAX_INTERVAL_MS = 30_000

/**
 * 1 Hz while a known active stage is pending; no interval for terminal or
 * unknown values. After consecutive fetch failures (no successful response
 * for that query yet, or a failed background refetch) the interval
 * exponentially backs off up to 30 s instead of retrying every second
 * forever. Extracted so the wire-level interval is unit-testable.
 */
export function importPollInterval(
  status: string | undefined,
  failureCount = 0
): number | false {
  const base =
    status === undefined || isPollableImportStatus(status)
      ? IMPORT_POLL_INTERVAL_MS
      : false
  if (base === false || failureCount <= 0) return base
  // 2^n grows fast; clamp the exponent before multiplying so the value
  // cannot overflow for a query that has failed for a very long time.
  const exponent = Math.min(failureCount, 5)
  return Math.min(IMPORT_POLL_MAX_INTERVAL_MS, base * 2 ** exponent)
}

/** Long-form stage sentences for the floating pill and the live status. */
export const IMPORT_STAGE_LABELS: Record<ImportStatus, string> = {
  parsing: "CSV wird gelesen…",
  importing: "Transaktionen werden gespeichert…",
  labeling: "Kategorien werden ermittelt…",
  completed: "Import abgeschlossen",
  failed: "Import fehlgeschlagen",
}

/** Short status labels for the import history rows. */
export const IMPORT_HISTORY_STATUS_LABELS: Record<ImportStatus, string> = {
  parsing: "Wird gelesen",
  importing: "Wird gespeichert",
  labeling: "Kategorisierung",
  completed: "Abgeschlossen",
  failed: "Fehlgeschlagen",
}

/**
 * Status labels for API payloads, which are not runtime-validated: a value
 * this build does not know (older/newer server, hand-edited DB) must render
 * as itself instead of an empty badge.
 */
function lookupLabel(
  labels: Record<ImportStatus, string>,
  status: string
): string {
  // Object.hasOwn, not a bare index: a raw DB value like "toString" or
  // "__proto__" would otherwise resolve to an inherited Object.prototype
  // member (a function), which React cannot render. See the same guard in
  // lib/agent/query/parse.ts.
  if (!Object.hasOwn(labels, status)) return status
  return labels[status as ImportStatus]
}

export function importStageLabel(status: string): string {
  return lookupLabel(IMPORT_STAGE_LABELS, status)
}

export function importHistoryStatusLabel(status: string): string {
  return lookupLabel(IMPORT_HISTORY_STATUS_LABELS, status)
}

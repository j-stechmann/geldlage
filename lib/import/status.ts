export type ImportStatus =
  "parsing" | "importing" | "labeling" | "completed" | "failed"

export const ACTIVE_IMPORT_STATUSES: readonly ImportStatus[] = [
  "parsing",
  "importing",
  "labeling",
]

export const TERMINAL_IMPORT_STATUSES: readonly ImportStatus[] = [
  "completed",
  "failed",
]

export function isTerminalImportStatus(
  status: ImportStatus
): status is "completed" | "failed" {
  return status === "completed" || status === "failed"
}

/** Long-form stage labels for the floating progress pill / active card. */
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

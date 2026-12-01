/** German duplicate count used by the import toast, pill and history. */
export function duplicateLabel(count: number): string {
  return `${count} ${count === 1 ? "Duplikat" : "Duplikate"}`
}

/** Written by startup recovery; keep producer and translation in sync. */
export const IMPORT_ERROR_SERVER_RESTART = "interrupted by server restart"

const IMPORT_ERROR_MESSAGES = new Map<string, string>([
  [IMPORT_ERROR_SERVER_RESTART, "Vom Serverneustart unterbrochen"],
])

/** User-facing text for a persisted batch error. */
export function importErrorText(error: string | null): string {
  const text = error ?? "Unbekannter Fehler"
  return IMPORT_ERROR_MESSAGES.get(text) ?? text
}

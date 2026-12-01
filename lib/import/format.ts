/** German duplicate count used by the import toast, pill and history. */
export function duplicateLabel(count: number): string {
  return `${count} ${count === 1 ? "Duplikat" : "Duplikate"}`
}

const IMPORT_ERROR_MESSAGES: Record<string, string> = {
  "interrupted by server restart": "Vom Serverneustart unterbrochen",
}

/** User-facing text for a persisted batch error. */
export function importErrorText(error: string | null): string {
  const text = error ?? "Unbekannter Fehler"
  return IMPORT_ERROR_MESSAGES[text] ?? text
}

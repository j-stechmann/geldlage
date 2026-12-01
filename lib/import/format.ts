/**
 * Client-safe German import copy (toast, pill, history). No DB imports.
 */
import type { ImportBatchRow } from "@/lib/contracts/imports"
import { IMPORT_ERROR_SERVER_RESTART } from "@/lib/import/errors"
import { missingLabelCount } from "@/lib/import/progress"

/** German duplicate count used by the import toast, pill and history. */
export function duplicateLabel(count: number): string {
  return `${count} ${count === 1 ? "Duplikat" : "Duplikate"}`
}

/** German row count (the card's "1 Zeile", not "1 Zeilen"). */
export function rowsLabel(count: number): string {
  return `${count} ${count === 1 ? "Zeile" : "Zeilen"}`
}

/**
 * Shared "ohne Kategorie" count copy. The noun matters: "1 ohne Kategorie" is
 * not a German sentence, while "1 Zeile ohne Kategorie" is.
 */
export function missingCategoryLabel(count: number): string {
  return `${rowsLabel(count)} ohne Kategorie`
}

/**
 * The one terminal "ohne Kategorie" suffix shared by the pill, card, history
 * and toast. The failed share is included everywhere (not only the pill) so
 * the surfaces cannot disagree about how many rows need a retry.
 */
export function missingCategorySummary(
  batch: Pick<ImportBatchRow, "labelsTotal" | "labelsDone" | "labelsFailed">
): string {
  const missing = missingLabelCount(batch)
  if (missing === 0) return ""
  const failed =
    batch.labelsFailed > 0 ? `, davon ${batch.labelsFailed} fehlgeschlagen` : ""
  return `${missingCategoryLabel(missing)}${failed}`
}

/** Relative German age for outcomes older than a minute; "" otherwise. */
export function importOutcomeAge(updatedAt: string, now = Date.now()): string {
  const then = Date.parse(updatedAt)
  if (!Number.isFinite(then)) return ""
  const minutes = Math.floor((now - then) / 60_000)
  if (minutes < 1) return ""
  if (minutes < 60) return `vor ${minutes} Min.`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `vor ${hours} Std.`
  const days = Math.floor(hours / 24)
  return days === 1 ? "vor 1 Tag" : `vor ${days} Tagen`
}

const IMPORT_ERROR_MESSAGES = new Map<string, string>([
  [
    IMPORT_ERROR_SERVER_RESTART,
    "Der Import wurde durch einen Serverneustart unterbrochen.",
  ],
])

/**
 * Known persisted parser/job messages are technical English strings (the
 * pipeline stores `err.message`). Translate the recognizable ones so the
 * German-only UI never shows a raw English sentence; anything else falls back
 * to a generic German sentence (the detailed message stays in the server log).
 * Order matters: the specific row/sign patterns precede the generic row one.
 */
const IMPORT_ERROR_PATTERNS: Array<
  [RegExp, string | ((m: RegExpMatchArray) => string)]
> = [
  [/^missing preamble:/, "Die CSV-Datei enthält keine Kontozeile."],
  [
    /^preamble row 1: missing account name$/,
    "In der Kontozeile fehlt der Kontoname.",
  ],
  [
    /^preamble row 1: invalid or missing account IBAN/,
    "Die IBAN in der Kontozeile ist ungültig oder fehlt.",
  ],
  [/^cannot parse Kontostand date/, "Das Datum des Kontostands ist ungültig."],
  [/^Kontostand row has no amount$/, "Beim Kontostand fehlt der Betrag."],
  [
    /^header row not found/,
    "In der CSV-Datei wurde keine DKB-Kopfzeile gefunden.",
  ],
  [/^CSV syntax error:/, "Die CSV-Datei ist syntaktisch fehlerhaft."],
  [
    /^missing column "(.+)" in header row$/,
    (m) => `In der Kopfzeile fehlt die Spalte „${m[1]}“.`,
  ],
  [
    /^row (\d+): .*(?:Ausgang|Eingang) but amount is/,
    (m) =>
      `Zeile ${m[1]}: Das Vorzeichen des Betrags passt nicht zum Umsatztyp.`,
  ],
  [/^row (\d+): /, (m) => `Zeile ${m[1]} enthält einen ungültigen Wert.`],
  [/^parse failed:/, "Die CSV-Datei konnte nicht gelesen werden."],
  [
    /^could not resolve account (.+)$/,
    (m) => `Das Konto ${m[1]} konnte nicht zugeordnet werden.`,
  ],
  [
    /^dedupe invariant violated:/,
    "Beim Import ist ein interner Fehler aufgetreten.",
  ],
  // Upload-route error codes (the POST rejects before a batch exists).
  [/^no file provided/, "Keine Datei ausgewählt."],
  [
    /^file too large \(max (\d+) MB\)$/,
    (m) => `Die Datei ist zu groß (max. ${m[1]} MB).`,
  ],
  [/^file is empty$/, "Die Datei ist leer."],
  [/^failed to inspect file$/, "Die Datei konnte nicht geprüft werden."],
  [/^internal_error$/, "Beim Import ist ein interner Fehler aufgetreten."],
  [/^import_in_progress$/, "Es läuft bereits ein Import."],
]

/** User-facing text for a persisted batch error. */
export function importErrorText(error: string | null): string {
  // An empty/whitespace persisted message is not a useful error line: render
  // the same fallback as a missing one instead of a blank destructive row.
  // Trim before matching so a legacy/hand-edited message with trailing
  // whitespace still hits the exact restart sentinel and anchored patterns.
  const text = error?.trim() ?? ""
  if (!text) return "Unbekannter Fehler."
  const exact = IMPORT_ERROR_MESSAGES.get(text)
  if (exact) return exact
  for (const [pattern, message] of IMPORT_ERROR_PATTERNS) {
    const match = text.match(pattern)
    if (match) {
      return typeof message === "string" ? message : message(match)
    }
  }
  return "Der Import ist fehlgeschlagen. Bitte versuche es erneut."
}

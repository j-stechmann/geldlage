/**
 * Client-safe German import copy (toast, pill, history). No DB imports.
 */
import type { ImportBatchRow } from "@/lib/contracts/imports"
import { IMPORT_ERROR_SERVER_RESTART } from "@/lib/import/errors"

/** German duplicate count used by the import toast, pill and history. */
export function duplicateLabel(count: number): string {
  return `${count} ${count === 1 ? "Duplikat" : "Duplikate"}`
}

/** German row count (the card's "1 Zeile", not "1 Zeilen"). */
export function rowsLabel(count: number): string {
  return `${count} ${count === 1 ? "Zeile" : "Zeilen"}`
}

/**
 * Rows still without a category = everything not successfully labeled. This
 * includes `failed` and exhausted-`pending` rows, so the pill, card and
 * history agree on one number.
 */
export function missingLabelCount(
  batch: Pick<ImportBatchRow, "labelsTotal" | "labelsDone">
): number {
  return Math.max(0, batch.labelsTotal - batch.labelsDone)
}

/** 0–99 while work remains; 100 only when the part reaches the total. */
export function importProgressPercent(part: number, total: number): number {
  if (total <= 0) return 0
  if (part >= total) return 100
  return Math.min(99, Math.max(0, Math.round((part / total) * 100)))
}

/** Relative German age for replayed outcomes; "" for just-now/invalid. */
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

/** User-facing text for a persisted batch error. */
export function importErrorText(error: string | null): string {
  const text = error ?? "Unbekannter Fehler"
  return IMPORT_ERROR_MESSAGES.get(text) ?? text
}

import type { ImportBatchRow } from "@/lib/contracts/imports"

/**
 * Client-safe import progress math (ADR-0019 live counters). Kept out of the
 * German copy module so the shared counter semantics have one owner.
 */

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

/**
 * 0–99 while work remains; 100 only when the part reaches the total *and* the
 * caller says the batch is complete. Pass `complete: false` for the active
 * pill/card: all rows can be labeled/failed a tick before the worker flips the
 * batch to `completed`, and a 100 % bar under "Kategorien werden ermittelt…"
 * reads as stuck.
 */
export function importProgressPercent(
  part: number,
  total: number,
  complete = true
): number {
  if (total <= 0) return 0
  if (part >= total) return complete ? 100 : 99
  return Math.min(99, Math.max(0, Math.round((part / total) * 100)))
}

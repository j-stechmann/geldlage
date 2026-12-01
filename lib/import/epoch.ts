import { sql } from "drizzle-orm"
import { importBatches } from "@/lib/db/schema"

/**
 * A completion epoch that is strictly later than the row's previous one even
 * when two runs finish in the same millisecond. Used for both `completed_at`
 * and `updated_at` so an acknowledgment/dismissal marker can distinguish the
 * second run from the first.
 */
export function monotonicCompletedAtSql(now: string) {
  return sql`CASE
    WHEN ${importBatches.completedAt} IS NULL OR ${now} > ${importBatches.completedAt}
      THEN ${now}
    ELSE COALESCE(
      strftime('%Y-%m-%dT%H:%M:%fZ',
        julianday(${importBatches.completedAt}) + 1.0 / 86400000),
      ${now})
  END`
}

/**
 * Server-only ordered import reads (drizzle + `lib/db`). Kept out of the
 * client bundle; only route handlers and their tests may import this module
 * (enforced by `tests/import-storage-boundary.test.ts`).
 */
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm"
import type { Db } from "@/lib/db"
import { ACTIVE_IMPORT_STATUS_SQL, importBatches } from "@/lib/db/schema"
import {
  IMPORT_RECENT_OUTCOME_LIMIT,
  TERMINAL_IMPORT_STATUSES,
} from "@/lib/contracts/imports"

/**
 * The bootstrap's active-batch read. Kept next to the route (and out of the
 * route module, whose exports are constrained by Next) so the index-plan test
 * exercises the exact SQL shape the route runs. The statuses stay literal
 * because SQLite can only prove the partial-index predicate for a literal
 * `IN (...)`, not for bound parameters.
 */
export function activeImportsQuery(
  db: Pick<Db, "select">,
  userId: number,
  order: "newest" | "oldest" = "newest"
) {
  return db
    .select()
    .from(importBatches)
    .where(
      and(
        eq(importBatches.userId, userId),
        sql`${importBatches.status} IN (${sql.raw(ACTIVE_IMPORT_STATUS_SQL)})`
      )
    )
    .orderBy(
      order === "oldest"
        ? asc(importBatches.createdAt)
        : desc(importBatches.createdAt),
      order === "oldest" ? asc(importBatches.id) : desc(importBatches.id)
    )
}

export function activeImportQuery(db: Pick<Db, "select">, userId: number) {
  return activeImportsQuery(db, userId).limit(1)
}

/**
 * The bootstrap's recent-terminal window. Bound parameters are fine here: the
 * ordered `(user_id, updated_at, id)` index serves the range/order; only the
 * partial active index needs literal statuses. Exported so the index-plan test
 * exercises the route's exact SQL shape.
 */
export function recentTerminalOutcomesQuery(
  db: Pick<Db, "select">,
  userId: number,
  cutoff: string,
  limit = IMPORT_RECENT_OUTCOME_LIMIT
) {
  return db
    .select()
    .from(importBatches)
    .where(
      and(
        eq(importBatches.userId, userId),
        inArray(importBatches.status, [...TERMINAL_IMPORT_STATUSES]),
        gte(importBatches.updatedAt, cutoff)
      )
    )
    .orderBy(desc(importBatches.updatedAt), desc(importBatches.id))
    .limit(limit)
}

/** The history page's newest-rows read, ordered by the user+created index. */
export function historyRowsQuery(
  db: Pick<Db, "select">,
  userId: number,
  limit = 50
) {
  return db
    .select()
    .from(importBatches)
    .where(eq(importBatches.userId, userId))
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(limit)
}

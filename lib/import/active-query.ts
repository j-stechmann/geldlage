import { and, asc, desc, eq, sql } from "drizzle-orm"
import type { Db } from "@/lib/db"
import { ACTIVE_IMPORT_STATUS_SQL, importBatches } from "@/lib/db/schema"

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

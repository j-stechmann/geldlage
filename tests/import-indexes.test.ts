import { describe, expect, it } from "vitest"
import { createTestDb, migrateSchema, type Db } from "@/lib/db"
import { activeImportQuery } from "@/lib/import/active-query"
import { seedUser } from "./helpers"

function indexNames(db: Db): string[] {
  return (
    db.$client.pragma("index_list(import_batches)") as Array<{ name: string }>
  ).map((index) => index.name)
}

function indexColumns(db: Db, name: string): string[] {
  return (
    db.$client.pragma(`index_info(${name})`) as Array<{ name: string }>
  ).map((column) => column.name)
}

function queryPlan(db: Db, sql: string, ...params: unknown[]): string {
  return (
    db.$client.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string
    }>
  )
    .map((row) => row.detail)
    .join("\n")
}

const TERMINAL_QUERY = `SELECT * FROM import_batches
  WHERE user_id = ? AND status IN ('completed', 'failed')
    AND updated_at >= '2025-01-01T00:00:00.000Z'
  ORDER BY updated_at DESC, id DESC LIMIT 10`
const HISTORY_QUERY = `SELECT * FROM import_batches
  WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50`

describe("import batch indexes", () => {
  it("creates the ordered user indexes and drops the superseded ones", () => {
    const db = createTestDb()
    try {
      expect(indexColumns(db, "import_batches_user_created_id_idx")).toEqual([
        "user_id",
        "created_at",
        "id",
      ])
      expect(indexColumns(db, "import_batches_user_updated_id_idx")).toEqual([
        "user_id",
        "updated_at",
        "id",
      ])
      expect(
        indexColumns(db, "import_batches_user_active_created_id_idx")
      ).toEqual(["user_id", "created_at", "id"])

      // A dev DB that ran an intermediate unreleased build still carries
      // status-prefixed composites; migrateSchema must drop them instead of
      // leaving write amplification behind (CREATE INDEX IF NOT EXISTS cannot
      // change them). No released schema ever had these names.
      db.$client.exec(
        `CREATE INDEX import_batches_user_status_created_idx
           ON import_batches (user_id, status, created_at)`
      )
      db.$client.exec(
        `CREATE INDEX import_batches_user_status_updated_idx
           ON import_batches (user_id, status, updated_at)`
      )
      // An intermediate build also shipped a partial index with a smaller
      // predicate. CREATE INDEX IF NOT EXISTS would keep it forever; migrate
      // must rebuild it for the current vocabulary.
      db.$client.exec(`DROP INDEX import_batches_user_active_created_id_idx`)
      db.$client.exec(
        `CREATE INDEX import_batches_user_active_created_id_idx
           ON import_batches (user_id, created_at, id)
           WHERE status IN ('parsing', 'importing')`
      )
      migrateSchema(db)

      const names = indexNames(db)
      expect(names).toContain("import_batches_user_created_id_idx")
      expect(names).toContain("import_batches_user_updated_id_idx")
      expect(names).not.toContain("import_batches_user_status_created_idx")
      expect(names).not.toContain("import_batches_user_status_updated_idx")
      const activeSql = (
        db.$client
          .prepare(
            `SELECT sql FROM sqlite_master
             WHERE type = 'index'
               AND name = 'import_batches_user_active_created_id_idx'`
          )
          .get() as { sql: string }
      ).sql
      expect(activeSql).toContain("('parsing', 'importing', 'labeling')")
    } finally {
      db.$client.close()
    }
  })

  it("serves the ordered terminal/history reads without a temp B-tree sort", () => {
    const db = createTestDb()
    try {
      const userId = seedUser(db)
      const insert = db.$client.prepare(
        `INSERT INTO import_batches
           (id, file_name, user_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      // Mostly terminal (the normal state); only a few active rows. This is
      // the distribution where the partial active index should win.
      const seed = db.$client.transaction(() => {
        for (let i = 0; i < 1000; i++) {
          const status =
            i < 3 ? "labeling" : i % 2 === 0 ? "completed" : "failed"
          const at = new Date(2026, 0, 1, 0, 0, i % 60).toISOString()
          insert.run(
            String(i).padStart(6, "0"),
            `${i}.csv`,
            userId,
            status,
            at,
            at
          )
        }
      })
      seed()

      // Production does not run ANALYZE, so pin the no-stats plan first: the
      // partial active index is user-scoped and already ordered, so even the
      // oldest (stuck) active row is one range scan with no sort.
      const active = activeImportQuery(db, userId).toSQL()
      const activePlan = queryPlan(db, active.sql, ...active.params)
      expect(activePlan).toContain("import_batches_user_active_created_id_idx")
      expect(activePlan).not.toContain("TEMP B-TREE")
      expect(activePlan.split("\n")).not.toContain("SCAN import_batches")

      db.$client.exec("ANALYZE")
      const activeAnalyzedPlan = queryPlan(db, active.sql, ...active.params)
      expect(activeAnalyzedPlan).toContain(
        "import_batches_user_active_created_id_idx"
      )
      expect(activeAnalyzedPlan).not.toContain("TEMP B-TREE")

      // The terminal window and the history read are pure ordered index
      // scans for one user; the `id` tie-break must not reintroduce a sort.
      const terminalPlan = queryPlan(db, TERMINAL_QUERY, userId)
      expect(terminalPlan).toContain("import_batches_user_updated_id_idx")
      expect(terminalPlan).not.toContain("TEMP B-TREE")

      const historyPlan = queryPlan(db, HISTORY_QUERY, userId)
      expect(historyPlan).toContain("import_batches_user_created_id_idx")
      expect(historyPlan).not.toContain("TEMP B-TREE")
    } finally {
      db.$client.close()
    }
  })
})

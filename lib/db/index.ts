import fs from "node:fs"
import path from "node:path"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { sql } from "drizzle-orm"
import Database from "better-sqlite3"
import * as schema from "./schema"
import { users as usersTable } from "./schema"
import { getConfig } from "@/lib/config"
import { pickCategoryColor } from "@/lib/category-colors"
import { DEFAULT_THREAD_TITLE } from "@/lib/agent/constants"
import { registerSqlFunctions } from "./search"

export type Db = ReturnType<typeof createDb>
/** Transaction callback parameter type (for helpers receiving `tx`). */
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0]

/**
 * One-time rename migration for the rebrand: the default DB file used to be
 * `dkb.db`. When the configured target does not exist yet but a pre-rebrand
 * `dkb.db` (with WAL sidecars) sits in the same directory, rename it over so
 * an upgrade keeps its data instead of silently starting fresh. The sidecars
 * move first, the main file last — every crash point heals on the next boot:
 * before any rename the migration just retries; after the sidecar renames the
 * main-file rename completes the set (`existsSync` skips what already moved).
 * A main-first order could instead strand a hot WAL: a crash between renames
 * would leave the target existing (next boot skips the migration) with
 * committed transactions stuck in the orphaned `dkb.db-wal`. An existing
 * target is never overwritten; `:memory:` is a no-op.
 */
function adoptLegacyDbFile(dbPath: string) {
  if (dbPath.includes(":memory:")) return
  const legacyPath = path.join(path.dirname(dbPath), "dkb.db")
  if (fs.existsSync(dbPath) || !fs.existsSync(legacyPath)) return
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(legacyPath + suffix)) {
      fs.renameSync(legacyPath + suffix, dbPath + suffix)
    }
  }
  fs.renameSync(legacyPath, dbPath)
  console.log(
    `[startup] adopted pre-rebrand database: ${legacyPath} → ${dbPath}`
  )
}

function createDb() {
  const dbPath = getConfig().DATABASE_PATH
  const dir = path.dirname(dbPath)
  fs.mkdirSync(dir, { recursive: true })
  adoptLegacyDbFile(dbPath)
  const sqlite = new Database(dbPath)
  sqlite.pragma("journal_mode = WAL")
  sqlite.pragma("foreign_keys = ON")
  sqlite.pragma("busy_timeout = 5000")
  return drizzle(sqlite, { schema })
}

type DbHolder = { __geldlageDb?: Db; __geldlageMigrated?: boolean }

const globalRef = globalThis as unknown as {
  __geldlageDbHolder?: DbHolder
  __geldlageTestDb?: Db
}

export function getDb(): Db {
  if (process.env.VITEST && globalRef.__geldlageTestDb) {
    // injected handles normally come from createTestDb()/createSchemaSqlite,
    // which already registered; the WeakSet makes this free and covers a raw
    // drizzle handle injected by a future test
    registerSqlFunctions(globalRef.__geldlageTestDb.$client)
    return globalRef.__geldlageTestDb
  }
  if (!globalRef.__geldlageDbHolder) {
    globalRef.__geldlageDbHolder = {}
  }
  const holder = globalRef.__geldlageDbHolder
  if (!holder.__geldlageDb) {
    holder.__geldlageDb = createDb()
    createSchemaSqlite(holder.__geldlageDb)
  }
  // The global holder survives Next dev hot reloads, so a handle created by
  // an older module (before search_fold existed) would otherwise never gain
  // the function. One-time per connection via the WeakSet in search.ts.
  registerSqlFunctions(holder.__geldlageDb.$client)
  // Dev hot reload can change the schema under a surviving connection, so
  // re-check there. Production only needs the once-per-process migration;
  // repeating it on every API call (auth now opens the DB per request) would
  // re-scan users for the legacy-issuer migration and re-read sqlite_master
  // at 1 Hz.
  if (process.env.NODE_ENV !== "production" || !holder.__geldlageMigrated) {
    migrateSchema(holder.__geldlageDb)
    holder.__geldlageMigrated = true
  }
  return holder.__geldlageDb
}

/** For tests: inject an in-memory DB. */
export function setTestDb(db: Db) {
  globalRef.__geldlageTestDb = db
}

/** For tests: forget an injected DB so the default path resumes. */
export function resetTestDbForTest() {
  globalRef.__geldlageTestDb = undefined
}

/** For tests: forget the default (file) DB singleton, e.g. after changing DATABASE_PATH. */
export function resetDefaultDbForTest() {
  globalRef.__geldlageDbHolder = undefined
}

export function createTestDb(): Db {
  const sqlite = new Database(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const db = drizzle(sqlite, { schema })
  createSchemaSqlite(db)
  return db
}

/** Create all tables idempotently (drizzle-kit push equivalent, code-first). */
export function createSchemaSqlite(db: Db) {
  // Connection-level SQL functions (search_fold for LIKE search) must exist
  // before the first query, not just before the first table write.
  registerSqlFunctions(db.$client)
  dropLegacyUserlessTables(db)
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_issuer_subject_unique ON users (issuer, subject)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      iban TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_user_iban_unique ON accounts (user_id, iban)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS import_batches (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id),
      status TEXT NOT NULL DEFAULT 'parsing',
      error TEXT,
      snapshot_date TEXT,
      snapshot_amount_cents INTEGER,
      rows_total INTEGER NOT NULL DEFAULT 0,
      rows_imported INTEGER NOT NULL DEFAULT 0,
      rows_duplicate INTEGER NOT NULL DEFAULT 0,
      rows_updated INTEGER NOT NULL DEFAULT 0,
      labels_total INTEGER NOT NULL DEFAULT 0,
      labels_done INTEGER NOT NULL DEFAULT 0,
      labels_failed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_status_idx ON import_batches (status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_user_created_id_idx ON import_batches (user_id, created_at, id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_user_updated_id_idx ON import_batches (user_id, updated_at, id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_user_active_created_id_idx ON import_batches (user_id, created_at, id) WHERE status IN (${schema.ACTIVE_IMPORT_STATUS_SQL})`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      language TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'llm',
      usage_count INTEGER NOT NULL DEFAULT 0,
      color TEXT,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS categories_user_name_key_unique ON categories (user_id, name_key)`
  )
  // Only when the table already has the column — old-shape DBs get it via
  // migrateSchema (which also creates the index after backfilling colors).
  {
    const categoryCols = db
      .all<{ name: string }>(`PRAGMA table_info(categories)`)
      .map((c) => c.name)
    if (categoryCols.includes("color")) {
      db.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS categories_color_unique ON categories (color)`
      )
    }
  }
  db.run(`
    CREATE TABLE IF NOT EXISTS label_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      label_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      payer TEXT NOT NULL CHECK (payer <> ''),
      payee TEXT NOT NULL CHECK (payee <> ''),
      counterparty_iban TEXT NOT NULL CHECK (counterparty_iban <> ''),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS label_rules_triple_unique ON label_rules (user_id, payer, payee, counterparty_iban)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS label_rules_label_idx ON label_rules (label_id)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      batch_id TEXT REFERENCES import_batches(id),
      booking_date TEXT NOT NULL,
      value_date TEXT,
      status TEXT NOT NULL DEFAULT 'Gebucht',
      payer TEXT,
      payee TEXT,
      purpose TEXT,
      type TEXT NOT NULL,
      counterparty_iban TEXT,
      amount_cents INTEGER NOT NULL,
      creditor_id TEXT,
      mandate_ref TEXT,
      customer_ref TEXT,
      category_id INTEGER REFERENCES categories(id),
      label_status TEXT NOT NULL DEFAULT 'pending',
      label_attempts INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT NOT NULL,
      occurrence_index INTEGER NOT NULL DEFAULT 0,
      hash_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS transactions_dedupe_unique ON transactions (account_id, source_hash, occurrence_index)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_user_booking_idx ON transactions (user_id, booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_account_booking_idx ON transactions (account_id, booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_booking_date_idx ON transactions (booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_label_status_idx ON transactions (label_status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_batch_id_idx ON transactions (batch_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_category_idx ON transactions (category_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_payee_idx ON transactions (payee)`
  )
  // ── planned transactions (ADR-0035): virtual, recurring or one-off.
  // Never inserted into transactions — the forecast expands occurrences and
  // matches them read-time against booked rows (lib/planning/matching.ts).
  // The status CHECK is runtime-enforced here; the drizzle check() defs in
  // schema.ts must stay in sync with it.
  db.run(`
    CREATE TABLE IF NOT EXISTS planned_transactions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id),
      counterparty TEXT,
      purpose TEXT,
      amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
      category_id INTEGER REFERENCES categories(id),
      dtstart TEXT NOT NULL,
      rrule TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${schema.PLAN_STATUS_SQL})),
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS planned_transactions_user_status_idx ON planned_transactions (user_id, status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS planned_transactions_account_idx ON planned_transactions (account_id)`
  )
  // ── prediction models (ADR-0038): automatic per-account/all-accounts daily
  // forecast artifacts. One current row per scope; `scope_key` makes the
  // NULL-account all-model uniquely addressable.
  db.run(`
    CREATE TABLE IF NOT EXISTS prediction_models (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'training', 'failed')),
      algorithm TEXT NOT NULL,
      feature_version INTEGER NOT NULL,
      data_from TEXT,
      data_to TEXT,
      day_count INTEGER,
      transaction_count INTEGER,
      data_signature TEXT,
      plan_signature TEXT,
      artifact_json TEXT,
      metrics_json TEXT,
      checksum TEXT,
      last_error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      trained_at TEXT,
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CONSTRAINT prediction_models_scope_check CHECK ((account_id IS NULL AND scope_key = 'all') OR (account_id IS NOT NULL AND scope_key = 'account:' || account_id))
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS prediction_models_user_scope_unique ON prediction_models (user_id, scope_key)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS prediction_models_user_account_idx ON prediction_models (user_id, account_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS prediction_models_status_idx ON prediction_models (status)`
  )
  // ── agent chat (ADR-0033): threads + invites/members + messages. The
  // role CHECK is runtime-enforced here; the drizzle check() defs in
  // schema.ts must stay in sync with it.
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL DEFAULT '${DEFAULT_THREAD_TITLE}',
      seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_threads_user_updated_idx ON chat_threads (user_id, updated_at)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_thread_members (
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      state TEXT NOT NULL DEFAULT 'invited',
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS chat_thread_members_pk ON chat_thread_members (thread_id, user_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_thread_members_user_idx ON chat_thread_members (user_id, state)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
      content TEXT NOT NULL,
      reasoning TEXT,
      tool_name TEXT,
      tool_args TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      created_at TEXT NOT NULL,
      thread_seq INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_messages_thread_sort_idx ON chat_messages (thread_id, thread_seq, id)`
  )
  // Runtime role enforcement for the hand-written DDL; the drizzle check()
  // defs in schema.ts must stay in sync with it.
}

/**
 * Ensure schema exists on the default (file) database.
 *
 * `getDb()` creates the tables on a fresh handle and runs the idempotent
 * migrations (once per production process, every dev call), so the boot hook
 * must not run that migration again: repeating it also repeated its legacy-user
 * scan for no additional guarantee. An injected test handle bypasses getDb's
 * create/migrate path, so keep the explicit setup for that case.
 */
export function ensureSchema() {
  const db = getDb()
  if (globalRef.__geldlageTestDb === db) {
    createSchemaSqlite(db)
    migrateSchema(db)
  }
}

/**
 * Idempotent migrations: column additions for tables that already exist on
 * disk (CREATE TABLE IF NOT EXISTS never alters a live table). Dev re-checks
 * on every getDb() so a hot-reload picks up new columns without a restart;
 * production runs once per process on the first getDb() (see getDb below).
 * The color backfill is skipped once settled per db instance (WeakSet): a
 * hot-reload creates a fresh singleton, so the check always runs when it
 * can find work, and the per-request COUNT scan only costs one boot.
 */
const colorHealSettled = new WeakSet<object>()

/**
 * One-time issuer migration for the rebrand: users are keyed on
 * `(issuer, subject)` and the rebrand changed the dev issuer URL
 * (`…/application/o/dkb-analytics/` → `…/application/o/geldlage/`), so
 * pre-rebrand logins JIT-provision a fresh (empty) workspace while their
 * data stays owned by the old issuer identity. Rewriting the stored issuer
 * to the configured `OIDC_ISSUER_URL` re-attaches those workspaces; a
 * genuine multi-issuer deployment (multiple distinct provider URLs in
 * `users.issuer`) is deliberately left untouched — the rewrite only fires
 * when every existing user matches the exact legacy issuer, which cannot
 * be confused with a second, still-live provider. The JIT-created empty
 * duplicate (same subject under the new issuer) is merged into the
 * migrated user first: its id wins (older), duplicates move over, the
 * empty row is deleted. Idempotent: after the rewrite no row matches the
 * legacy issuer and the next check is a cheap no-op read.
 */
function adoptLegacyIssuer(db: Db) {
  let legacyIssuer: string | undefined
  try {
    legacyIssuer = getConfig().LEGACY_OIDC_ISSUER_URL
  } catch {
    return
  }
  if (!legacyIssuer) return
  const all = db.all<{ id: number; issuer: string; subject: string }>(
    `SELECT id, issuer, subject FROM users`
  )
  const legacyUsers = all.filter((u) => u.issuer === legacyIssuer)
  if (legacyUsers.length === 0) return
  const targetIssuer = getConfig().OIDC_ISSUER_URL
  if (targetIssuer === legacyIssuer) return
  // Only touch data whose every issuer is either the legacy one or the
  // configured target: that pattern is exactly "pre-rebrand rows plus at
  // most JIT-created duplicates". A real multi-provider deployment (a third
  // live issuer) must keep its identities — skip with a loud warning.
  const unexpected = all.some(
    (u) => u.issuer !== legacyIssuer && u.issuer !== targetIssuer
  )
  if (unexpected) {
    console.warn(
      `[startup] other issuers present in users — skipping legacy issuer migration (${legacyIssuer})`
    )
    return
  }
  // Every table with a users(id) FK must be listed here (no ON DELETE
  // action exists): a missed table keeps the duplicate's FK alive and the
  // DELETE FROM users below fails the whole startup migration. The agent
  // chat tables (ADR-0033) carry the FK too; chat_thread_members'
  // (thread_id, user_id) uniqueness gets the pre-merge cleanup below.
  const existingTables = new Set(
    db
      .all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table'`
      )
      .map((row) => row.name)
  )
  const childTables = [
    "accounts",
    "categories",
    "label_rules",
    "import_batches",
    "planned_transactions",
    "prediction_models",
    "transactions",
    "chat_threads",
    "chat_thread_members",
    "chat_messages",
  ].filter((table) => existingTables.has(table))
  for (const legacyUser of legacyUsers) {
    // A JIT-created duplicate (same subject, already on the new issuer) is
    // merged into the legacy user: its data moves over, the row is deleted,
    // and the legacy id survives (FKs elsewhere stay valid).
    const duplicate = db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(
        sql`${usersTable.issuer} = ${targetIssuer} AND ${usersTable.subject} = ${legacyUser.subject}`
      )
      .get()
    db.transaction((tx) => {
      if (duplicate) {
        // chat_thread_members re-points can clash with the merged user's
        // own (thread_id, user_id) row: both ids may hold explicit
        // memberships on one thread (owner rows are never stored, but
        // invites can bind memberships to both). Drop the duplicate's
        // conflicting row FIRST so the generic re-point below cannot hit
        // the unique index — the surviving row belongs to the identity
        // that keeps its id, state and all (dropping one of two rows
        // representing the same human's membership loses only its state).
        tx.run(
          sql`DELETE FROM chat_thread_members WHERE user_id = ${duplicate.id}
              AND EXISTS (
                SELECT 1 FROM chat_thread_members AS other
                WHERE other.thread_id = chat_thread_members.thread_id
                  AND other.user_id = ${legacyUser.id}
              )`
        )
        // prediction_models carries a (user_id, scope_key) unique index:
        // the duplicate's all-accounts row would collide with the legacy
        // user's own all-model during the generic re-point. Drop the
        // duplicate's colliding scope first (the legacy model wins, exactly
        // like the membership cleanup above).
        if (existingTables.has("prediction_models")) {
          tx.run(
            sql`DELETE FROM prediction_models WHERE user_id = ${duplicate.id}
                AND EXISTS (
                  SELECT 1 FROM prediction_models AS other
                  WHERE other.user_id = ${legacyUser.id}
                    AND other.scope_key = prediction_models.scope_key
                )`
          )
        }
        for (const table of childTables) {
          tx.run(
            sql`UPDATE ${sql.raw(table)} SET user_id = ${legacyUser.id} WHERE user_id = ${duplicate.id}`
          )
        }
        tx.run(sql`DELETE FROM users WHERE id = ${duplicate.id}`)
      }
      tx.run(
        sql`UPDATE users SET issuer = ${targetIssuer} WHERE id = ${legacyUser.id}`
      )
    })
    console.log(
      `[startup] migrated user #${legacyUser.id} to ${targetIssuer}` +
        (duplicate ? ` (merged duplicate #${duplicate.id})` : "")
    )
  }
  console.log(
    `[startup] migrated users off legacy issuer: ${legacyIssuer} → ${targetIssuer}`
  )
}

/**
 * Drop pre-multi-user tables (no user_id column): children first. The
 * canonical user-shaped DDL in createSchemaSqlite/migrateSchema recreates
 * them right after. Runs from both paths so a fresh singleton AND a
 * hot-reloaded one heal the file DB.
 */
function dropLegacyUserlessTables(db: Db) {
  const cols = (table: string) =>
    db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name)
  const legacy = [
    "transactions",
    "label_rules",
    "categories",
    "import_batches",
    "accounts",
  ]
  const stale = legacy.filter((t) => {
    const tableCols = cols(t)
    return tableCols.length > 0 && !tableCols.includes("user_id")
  })
  if (stale.length === 0) return
  // FK enforcement cannot be toggled inside a transaction (SQLite ignores
  // the pragma there) — drops run with FKs on, so the children-first order
  // below is load-bearing. legacy is ordered children-first on purpose.
  for (const t of legacy) {
    if (cols(t).length > 0) db.run(`DROP TABLE IF EXISTS ${t}`)
  }
}

/**
 * The partial active-import index embeds the status vocabulary in its WHERE
 * clause. `CREATE INDEX IF NOT EXISTS` silently keeps an old predicate when
 * that vocabulary changes (or is reordered), so existing DBs would stop using
 * the index. Rebuild only when the stored predicate differs.
 */
function ensureActiveImportIndex(db: Db) {
  const name = "import_batches_user_active_created_id_idx"
  const row = db.all<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = '${name}'`
  )[0]
  const columns = row
    ? db
        .all<{ name: string }>(`PRAGMA index_info(${name})`)
        .map((column) => column.name)
    : []
  const columnsMatch =
    columns.length === 3 &&
    columns[0] === "user_id" &&
    columns[1] === "created_at" &&
    columns[2] === "id"
  // Normalize quoting/spacing so an equivalent predicate written by another
  // tool (e.g. `"status" IN (...)`) does not trigger DDL on every request.
  const normalizedSql = row?.sql
    .replace(/[`"[\]]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase()
  const expected = schema.ACTIVE_IMPORT_STATUS_SQL.replace(/["`]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase()
  // Compare the whole index SQL, not just the status list: a partial index
  // carrying an extra predicate (e.g. `AND created_at IS NOT NULL`) has the
  // right columns/statuses but SQLite cannot prove it for the active query, so
  // it must be rebuilt too.
  const expectedSql = `createindex${name}onimport_batches(user_id,created_at,id)wherestatusin(${expected})`
  if (row && columnsMatch && normalizedSql === expectedSql) return
  db.run(`DROP INDEX IF EXISTS ${name}`)
  db.run(
    `CREATE INDEX IF NOT EXISTS ${name} ON import_batches (user_id, created_at, id) WHERE status IN (${schema.ACTIVE_IMPORT_STATUS_SQL})`
  )
}

export function migrateSchema(db: Db) {
  const cols = (table: string) =>
    db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name)
  // ── multi-user migration (v2.0): fresh start for everyone ────────────
  // Pre-user tables carry no user_id. Backfilling them would need an owner,
  // and the multi-user design discards single-user-era data (ADR-0032), so
  // the legacy tables are dropped wholesale and recreated with user_id by
  // the canonical DDL below. Runs in both createSchemaSqlite (fresh getDb)
  // and here (hot-reload heal) — same as the old label_rules shape check.
  dropLegacyUserlessTables(db)
  // The branch that introduced prediction_models originally created its
  // artifact columns NOT NULL; a development/hot-reload database may still
  // carry that shape. The table is derived cache data, so rebuilding it is
  // safe and lets failed/training rows exist before the first artifact.
  {
    const predictionColumns = db.all<{ name: string; notnull: number }>(
      `PRAGMA table_info(prediction_models)`
    )
    const predictionSql =
      db.all<{ sql: string }>(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'prediction_models'`
      )[0]?.sql ?? ""
    const needsRebuild =
      predictionColumns.length > 0 &&
      (["data_from", "artifact_json", "checksum", "trained_at"].some((name) =>
        predictionColumns.some(
          (column) => column.name === name && column.notnull === 1
        )
      ) ||
        !predictionSql.includes("prediction_models_scope_check"))
    if (needsRebuild) db.run(`DROP TABLE prediction_models`)
  }
  adoptLegacyIssuer(db)
  if (!cols("import_batches").includes("rows_updated")) {
    db.run(
      `ALTER TABLE import_batches ADD COLUMN rows_updated INTEGER NOT NULL DEFAULT 0`
    )
  }
  if (!cols("categories").includes("origin")) {
    db.run(
      `ALTER TABLE categories ADD COLUMN origin TEXT NOT NULL DEFAULT 'llm'`
    )
  }
  if (!cols("categories").includes("usage_count")) {
    db.run(
      `ALTER TABLE categories ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0`
    )
  }
  {
    // Allocation + backfill in one transaction: SQLite DDL is transactional,
    // so a crash mid-backfill rolls the ALTER back and the next boot re-runs
    // it. NULL rows are healed on every boot (not only when the column first
    // appears) so legacy or interrupted backfills never render the
    // collision-prone hash fallback forever.
    const hasColorCol = cols("categories").includes("color")
    if (hasColorCol && colorHealSettled.has(db)) {
      // Column exists, no NULLs possible: every insert path allocates a
      // color and the transactional backfill healed all legacy rows once.
    } else {
      const nullCount = hasColorCol
        ? (db.all<{ n: number }>(
            `SELECT COUNT(*) AS n FROM categories WHERE color IS NULL`
          )[0]?.n ?? 0)
        : 0
      if (!hasColorCol || nullCount > 0) {
        db.transaction((tx) => {
          if (!hasColorCol) {
            tx.run(`ALTER TABLE categories ADD COLUMN color TEXT`)
          }
          // Backfill deterministically (id ASC): the first categories get the
          // curated palette, later ones get procedurally generated unique
          // colors. Existing non-NULL colors count as taken.
          const existing = tx
            .all<{ id: number }>(
              `SELECT id FROM categories WHERE color IS NULL ORDER BY id ASC`
            )
            .map((r) => r.id)
          const used = tx
            .all<{ color: string | null }>(
              `SELECT color FROM categories WHERE color IS NOT NULL`
            )
            .map((r) => r.color)
            .filter((c): c is string => c !== null)
          for (const id of existing) {
            const color = pickCategoryColor(used)
            tx.run(sql`UPDATE categories SET color = ${color} WHERE id = ${id}`)
            used.push(color)
          }
        })
      }
    }
    colorHealSettled.add(db)
  }
  // Enforce color uniqueness on DBs that predate the column. SQLite ignores
  // NULLs in unique indexes, so legacy NULL backfills don't clash.
  if (
    !db
      .all<{ name: string }>(`PRAGMA index_list(categories)`)
      .some((i) => i.name === "categories_color_unique")
  ) {
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS categories_color_unique ON categories (color)`
    )
  }
  // ── recreate tables that the multi-user migration dropped ─────────────
  // (createSchemaSqlite would handle fresh files; migrateSchema must also
  // heal the file DB after a drop without a restart.) The legacy-shape
  // label_rules check above predates user scoping and is kept for very old
  // files. After any drop, the canonical user-shaped DDL below recreates
  // everything (idempotent); users is created first as the FK target.
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_issuer_subject_unique ON users (issuer, subject)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      iban TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_user_iban_unique ON accounts (user_id, iban)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      language TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'llm',
      usage_count INTEGER NOT NULL DEFAULT 0,
      color TEXT,
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS categories_user_name_key_unique ON categories (user_id, name_key)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS import_batches (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id),
      status TEXT NOT NULL DEFAULT 'parsing',
      error TEXT,
      snapshot_date TEXT,
      snapshot_amount_cents INTEGER,
      rows_total INTEGER NOT NULL DEFAULT 0,
      rows_imported INTEGER NOT NULL DEFAULT 0,
      rows_duplicate INTEGER NOT NULL DEFAULT 0,
      rows_updated INTEGER NOT NULL DEFAULT 0,
      labels_total INTEGER NOT NULL DEFAULT 0,
      labels_done INTEGER NOT NULL DEFAULT 0,
      labels_failed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `)
  // Superseded by the user+timestamp indexes: a status prefix cannot satisfy
  // the ORDER BY across an IN list, and these never carried their own reads.
  // The names only exist in dev DBs that ran an intermediate build of this
  // unreleased feature (no released schema has them); dropping them keeps
  // those DBs from paying the write amplification forever.
  db.run(`DROP INDEX IF EXISTS import_batches_user_status_created_idx`)
  db.run(`DROP INDEX IF EXISTS import_batches_user_status_updated_idx`)
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_status_idx ON import_batches (status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_user_created_id_idx ON import_batches (user_id, created_at, id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS import_batches_user_updated_id_idx ON import_batches (user_id, updated_at, id)`
  )
  ensureActiveImportIndex(db)
  db.run(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      batch_id TEXT REFERENCES import_batches(id),
      booking_date TEXT NOT NULL,
      value_date TEXT,
      status TEXT NOT NULL DEFAULT 'Gebucht',
      payer TEXT,
      payee TEXT,
      purpose TEXT,
      type TEXT NOT NULL,
      counterparty_iban TEXT,
      amount_cents INTEGER NOT NULL,
      creditor_id TEXT,
      mandate_ref TEXT,
      customer_ref TEXT,
      category_id INTEGER REFERENCES categories(id),
      label_status TEXT NOT NULL DEFAULT 'pending',
      label_attempts INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT NOT NULL,
      occurrence_index INTEGER NOT NULL DEFAULT 0,
      hash_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS transactions_dedupe_unique ON transactions (account_id, source_hash, occurrence_index)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_user_booking_idx ON transactions (user_id, booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_account_booking_idx ON transactions (account_id, booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_booking_date_idx ON transactions (booking_date)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_label_status_idx ON transactions (label_status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_batch_id_idx ON transactions (batch_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_category_idx ON transactions (category_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS transactions_payee_idx ON transactions (payee)`
  )
  // ── planned transactions (ADR-0035): virtual, recurring or one-off.
  // Never inserted into transactions — the forecast expands occurrences and
  // matches them read-time against booked rows (lib/planning/matching.ts).
  // The status CHECK is runtime-enforced here; the drizzle check() defs in
  // schema.ts must stay in sync with it.
  db.run(`
    CREATE TABLE IF NOT EXISTS planned_transactions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id),
      counterparty TEXT,
      purpose TEXT,
      amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
      category_id INTEGER REFERENCES categories(id),
      dtstart TEXT NOT NULL,
      rrule TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${schema.PLAN_STATUS_SQL})),
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS planned_transactions_user_status_idx ON planned_transactions (user_id, status)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS planned_transactions_account_idx ON planned_transactions (account_id)`
  )
  // ── prediction models (ADR-0038): automatic per-account/all-accounts daily
  // forecast artifacts. One current row per scope; `scope_key` makes the
  // NULL-account all-model uniquely addressable.
  db.run(`
    CREATE TABLE IF NOT EXISTS prediction_models (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'training', 'failed')),
      algorithm TEXT NOT NULL,
      feature_version INTEGER NOT NULL,
      data_from TEXT,
      data_to TEXT,
      day_count INTEGER,
      transaction_count INTEGER,
      data_signature TEXT,
      plan_signature TEXT,
      artifact_json TEXT,
      metrics_json TEXT,
      checksum TEXT,
      last_error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      trained_at TEXT,
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CONSTRAINT prediction_models_scope_check CHECK ((account_id IS NULL AND scope_key = 'all') OR (account_id IS NOT NULL AND scope_key = 'account:' || account_id))
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS prediction_models_user_scope_unique ON prediction_models (user_id, scope_key)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS prediction_models_user_account_idx ON prediction_models (user_id, account_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS prediction_models_status_idx ON prediction_models (status)`
  )
  // ── agent chat (ADR-0033): threads + invites/members + messages. The
  // role CHECK is runtime-enforced here; the drizzle check() defs in
  // schema.ts must stay in sync with it.
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL DEFAULT '${DEFAULT_THREAD_TITLE}',
      seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_threads_user_updated_idx ON chat_threads (user_id, updated_at)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_thread_members (
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      state TEXT NOT NULL DEFAULT 'invited',
      created_at TEXT NOT NULL
    )
  `)
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS chat_thread_members_pk ON chat_thread_members (thread_id, user_id)`
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_thread_members_user_idx ON chat_thread_members (user_id, state)`
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
      content TEXT NOT NULL,
      reasoning TEXT,
      tool_name TEXT,
      tool_args TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      created_at TEXT NOT NULL,
      thread_seq INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS chat_messages_thread_sort_idx ON chat_messages (thread_id, thread_seq, id)`
  )
  // ── agent transcript replay (ADR-0033 amendment): assistant rows carry
  // their round's tool_calls in OpenAI wire JSON, tool rows the pairing
  // tool_call_id — the stored transcript doubles as replayable prompt
  // history. The ALTERs run BELOW the CREATE TABLE chat_messages above
  // (unlike the column upgrades further up, whose tables predate this
  // function): a DB that predates the chat tables gets the table from
  // the CREATE — already carrying both columns, turning the guarded
  // ALTERs into no-ops — while a pre-amendment chat_messages is
  // upgraded here. NULL on legacy rows: those replay as plain
  // user/assistant text and their tool rows stay display-only (no
  // backfill).
  if (!cols("chat_messages").includes("tool_calls")) {
    db.run(`ALTER TABLE chat_messages ADD COLUMN tool_calls TEXT`)
  }
  if (!cols("chat_messages").includes("tool_call_id")) {
    db.run(`ALTER TABLE chat_messages ADD COLUMN tool_call_id TEXT`)
  }
  // An earlier iteration carried a (user_id, created_at) index on
  // chat_messages; no query ever filtered by user_id (message access is
  // thread-scoped, gated in app code), so it is dropped — healing
  // databases that still have it, at no per-message write cost anymore.
  db.run(`DROP INDEX IF EXISTS chat_messages_user_created_idx`)
  // Runtime role enforcement for the hand-written DDL; the drizzle check()
  // defs in schema.ts must stay in sync with it.
}

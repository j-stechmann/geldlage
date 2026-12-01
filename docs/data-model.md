# Data model

The persistence layer is **SQLite via better-sqlite3, accessed synchronously
through drizzle-orm** (used only as a type-safe query builder — no drizzle-kit
migration files exist). Schema DDL is hand-written, code-first, and idempotent
([ADR-0005](adr/adr-0005-code-first-ddl.md)).

## Connection management

[lib/db/index.ts](../lib/db/index.ts) opens the database in `createDb()`:

1. `fs.mkdirSync` on the parent of `DATABASE_PATH` (default `./data/geldlage.db`).
2. One-time adoption of a pre-rebrand `dkb.db`: if the target does not exist
   but a `dkb.db` (with `-wal`/`-shm` sidecars) sits in the same directory,
   it is renamed over — WAL sidecars first, main file last, so a crash
   mid-rename always heals on the next boot (an existing target is never
   overwritten; `:memory:` is a no-op).
3. Open better-sqlite3 and set three pragmas:
   - `journal_mode = WAL` — concurrent readers while the worker writes;
   - `foreign_keys = ON` — label-rule cascade deletes depend on this;
   - `busy_timeout = 5000` — API route + label worker share one process but
     can still race on write locks across connections in tests.
4. Wrap in `drizzle(sqlite, { schema })`.

The connection is a **module singleton cached on `globalThis`**
(`globalThis.__geldlageDbHolder`) so dev hot-reloads reuse the handle. `getDb()`
additionally:

- returns the injected test DB when `process.env.VITEST` is set (the seam
  used by the whole test suite, see [testing.md](testing.md));
- re-runs `migrateSchema()` on **every call** — cheap idempotent re-check so
  a hot-reloaded singleton heals a file DB whose schema changed on disk.

Timestamps are **TEXT ISO-8601 strings** (`new Date().toISOString()` via
`$defaultFn`), not epoch integers — human-readable in any SQLite browser and
lexically sortable; the analytics engine slices months with
`substr(booking_date, 1, 7)` on exactly this format.

## Tables

Eleven tables ([lib/db/schema.ts](../lib/db/schema.ts)); every domain table
carries `user_id` — rows are invisible to other users
([ADR-0032](adr/adr-0032-multi-user-oidc.md)):

```mermaid
erDiagram
  USERS ||--o{ ACCOUNTS : "user_id"
  USERS ||--o{ IMPORT_BATCHES : "user_id"
  USERS ||--o{ CATEGORIES : "user_id"
  USERS ||--o{ LABEL_RULES : "user_id"
  USERS ||--o{ TRANSACTIONS : "user_id (denormalized)"
  USERS ||--o{ PLANNED_TRANSACTIONS : "user_id"
  USERS ||--o{ PREDICTION_MODELS : "user_id"
  USERS ||--o{ CHAT_THREADS : "user_id (owner)"
  USERS ||--o{ CHAT_THREAD_MEMBERS : "user_id"
  USERS ||--o{ CHAT_MESSAGES : "user_id (author, nullable)"
  ACCOUNTS ||--o{ TRANSACTIONS : "account_id"
  ACCOUNTS ||--o{ IMPORT_BATCHES : "account_id"
  ACCOUNTS ||--o{ PLANNED_TRANSACTIONS : "account_id (nullable)"
  ACCOUNTS ||--o{ PREDICTION_MODELS : "account_id (nullable, cascade)"
  IMPORT_BATCHES ||--o{ TRANSACTIONS : "batch_id"
  CATEGORIES ||--o{ TRANSACTIONS : "category_id"
  CATEGORIES ||--o{ LABEL_RULES : "label_id (cascade delete)"
  CATEGORIES ||--o{ PLANNED_TRANSACTIONS : "category_id (nullable)"
  CHAT_THREADS ||--o{ CHAT_THREAD_MEMBERS : "thread_id (cascade delete)"
  CHAT_THREADS ||--o{ CHAT_MESSAGES : "thread_id (cascade delete)"
```

### `users`

JIT-provisioned on first OIDC login ([ADR-0032](adr/adr-0032-multi-user-oidc.md)).

| Column       | Type          | Notes                                           |
| ------------ | ------------- | ----------------------------------------------- |
| `id`         | INTEGER PK    | autoincrement; the `user_id` stamped everywhere |
| `issuer`     | TEXT NOT NULL | OIDC issuer URL                                 |
| `subject`    | TEXT NOT NULL | OIDC `sub` claim                                |
| `name`       | TEXT NOT NULL | from the ID token (updated on next login)       |
| `email`      | TEXT NOT NULL | from the ID token (updated on next login)       |
| `created_at` | TEXT          | ISO                                             |

Unique index: `users_issuer_subject_unique` on `(issuer, subject)`.

### `accounts`

| Column       | Type          | Notes                                         |
| ------------ | ------------- | --------------------------------------------- |
| `id`         | INTEGER PK    | autoincrement                                 |
| `user_id`    | INTEGER FK    | owning user                                   |
| `iban`       | TEXT NOT NULL | unique **per user**; uppercased at parse time |
| `name`       | TEXT NOT NULL | from the CSV preamble (`Girokonto;…`)         |
| `created_at` | TEXT          | ISO                                           |

Unique index: `accounts_user_iban_unique` on `(user_id, iban)` — two users
importing the same IBAN get fully separate accounts.

### `import_batches`

One row per CSV upload; drives the progress UI.

| Column                                                       | Type           | Notes                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                         | TEXT PK        | UUID                                                                                                                                                                                                                                                                                    |
| `user_id`                                                    | INTEGER FK     | owning user                                                                                                                                                                                                                                                                             |
| `file_name`                                                  | TEXT           | original upload name                                                                                                                                                                                                                                                                    |
| `account_id`                                                 | INTEGER FK     | nullable until parse succeeds                                                                                                                                                                                                                                                           |
| `status`                                                     | TEXT           | state machine: `parsing → importing → labeling → completed`, plus `failed`; label deletion/rule apply/manual retry re-point `completed` (and retry also `failed`) back to `labeling` ([ADR-0010](adr/adr-0010-single-flight-import.md), [csv-import.md](csv-import.md#import-pipeline)) |
| `error`                                                      | TEXT           | failure reason                                                                                                                                                                                                                                                                          |
| `snapshot_date` / `snapshot_amount_cents`                    | TEXT / INTEGER | `Kontostand` preamble line; the balance anchor ([analytics.md](analytics.md))                                                                                                                                                                                                           |
| `rows_total / rows_imported / rows_duplicate / rows_updated` | INTEGER        | import stage counters                                                                                                                                                                                                                                                                   |
| `labels_total / labels_done / labels_failed`                 | INTEGER        | recorded counters — **read paths use live COUNT queries instead** ([ADR-0019](adr/adr-0019-live-batch-counters.md)); `labels_total` counts all labelable (`Gebucht`) rows the batch owns, including re-pointed updates                                                                  |
| `created_at / updated_at / completed_at`                     | TEXT           | `completed_at` is the monotonic last-completion epoch: kept on a re-point, cleared by a failure, refreshed on the next completion                                                                                                                                                       |

Indexes: `import_batches_status_idx` on `status` (startup recovery scans
non-user-scoped active statuses);
`import_batches_user_created_id_idx` on `(user_id, created_at, id)` for the
5 s import history; `import_batches_user_updated_id_idx` on
`(user_id, updated_at, id)` for the recent terminal window; and the partial
`import_batches_user_active_created_id_idx` on `(user_id, created_at, id)
WHERE status IN ('parsing','importing','labeling')` for the bootstrap's active
pick. The partial index is user-scoped and already ordered, so even the
oldest stuck `labeling` row is one range scan with no temp B-tree; the
terminal/history reads are sort-free too. The id column makes the
newest-first tie-break deterministic; a `status` prefix would force a temp
B-tree because the statuses are matched with `IN (…)`.

### `categories`

The label vocabulary ("Kategorien" in the UI).

| Column        | Type       | Notes                                                                                                           |
| ------------- | ---------- | --------------------------------------------------------------------------------------------------------------- |
| `id`          | INTEGER PK |                                                                                                                 |
| `user_id`     | INTEGER FK | owning user (labels are per user)                                                                               |
| `name`        | TEXT       | display name, ≤ 64 UTF-8 bytes, prompt-marker-free ([ADR-0017](adr/adr-0017-marker-neutralization-symmetry.md)) |
| `nameKey`     | TEXT       | normalized lookup key: trim, lowercase, collapsed spaces; unique per user                                       |
| `language`    | TEXT       | from `LLM_LANGUAGE`                                                                                             |
| `origin`      | TEXT       | `llm` (invented by the model) or `manual` (user-created/renamed/assigned); decides prune behavior               |
| `usage_count` | INTEGER    | bumped on apply/assign events — not a live transaction count                                                    |
| `color`       | TEXT       | permanent unique display color (oklch); NULL only as legacy fallback, unique index `categories_color_unique`    |

### `label_rules`

Learned suggestions, keyed on the **verbatim triple**:

| Column                                  | Type                    | Notes                                            |
| --------------------------------------- | ----------------------- | ------------------------------------------------ |
| `user_id`                               | INTEGER FK → users      | owning user                                      |
| `label_id`                              | INTEGER FK → categories | `ON DELETE CASCADE`                              |
| `payer` / `payee` / `counterparty_iban` | TEXT NOT NULL           | exact CSV values, never empty (`CHECK(x <> '')`) |
| `created_at`                            | TEXT                    |                                                  |

Unique index **`(user_id, payer, payee, counterparty_iban)`** makes matching
at-most-one-rule-per-triple-per-user by construction. See
[ADR-0018](adr/adr-0018-verbatim-triple-rule-keys.md).

### `transactions`

| Column                                                               | Type                 | Notes                                                                                |
| -------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------ |
| `id`                                                                 | TEXT PK              | UUID                                                                                 |
| `user_id`                                                            | INTEGER FK NOT NULL  | denormalized from the account for single-`WHERE` scoping                             |
| `account_id`                                                         | INTEGER FK NOT NULL  |                                                                                      |
| `batch_id`                                                           | TEXT FK              | nullable — UUID of `import_batches.id`                                               |
| `booking_date` / `value_date`                                        | TEXT NOT NULL / TEXT | ISO dates                                                                            |
| `status`                                                             | TEXT                 | `Gebucht` or `Nicht gebucht`, verbatim from DKB                                      |
| `payer` / `payee` / `purpose`                                        | TEXT                 | nullable, whitespace-normalized at parse time                                        |
| `type`                                                               | TEXT NOT NULL        | `Ausgang` / `Eingang`                                                                |
| `counterparty_iban` / `creditor_id` / `mandate_ref` / `customer_ref` | TEXT                 | reconciliation identity fields                                                       |
| `amount_cents`                                                       | INTEGER NOT NULL     | signed integer cents ([ADR-0002](adr/adr-0002-integer-cents.md))                     |
| `category_id`                                                        | INTEGER FK           | nullable — null = not yet labeled or failed                                          |
| `label_status`                                                       | TEXT                 | `pending / labeled / failed`                                                         |
| `label_attempts`                                                     | INTEGER              | incremented at claim time ([ADR-0014](adr/adr-0014-claim-time-attempt-increment.md)) |
| `source_hash`                                                        | TEXT NOT NULL        | SHA-256 content hash ([ADR-0006](adr/adr-0006-occurrence-aware-dedupe.md))           |
| `occurrence_index`                                                   | INTEGER              | multiset slot for identical transactions                                             |
| `hash_version`                                                       | INTEGER              | `1`; lets the hash shape evolve without breaking old rows                            |

Indexes: `transactions_dedupe_unique` UNIQUE `(account_id, source_hash,
occurrence_index)` — the dedupe linchpin — plus `account_booking`,
`booking_date`, `label_status` (worker claim scan), `batch_id`, `category`,
`payee`.

### `planned_transactions`

Virtual planned transactions ([ADR-0035](adr/adr-0035-planned-transactions-rrule.md);
the recurrence engine, matching and forecast live in
[lib/planning/](../lib/planning/), guide: [planning.md](planning.md)).
**Never inserted into `transactions`** — expansion + read-time matching
compute everything per request ([ADR-0035](adr/adr-0035-planned-transactions-rrule.md)).

| Column                      | Type                    | Notes                                                                                                                                                                                               |
| --------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                        | TEXT PK                 | UUID                                                                                                                                                                                                |
| `user_id`                   | INTEGER FK → users      | owning user                                                                                                                                                                                         |
| `account_id`                | INTEGER FK → accounts   | nullable — NULL = "any account"                                                                                                                                                                     |
| `counterparty`              | TEXT                    | free text; drives the occurrence match (normalized substring vs. payer/payee)                                                                                                                       |
| `purpose`                   | TEXT                    | free text                                                                                                                                                                                           |
| `amount_cents`              | INTEGER NOT NULL        | signed ([ADR-0002](adr/adr-0002-integer-cents.md)); CHECK `<> 0`                                                                                                                                    |
| `category_id`               | INTEGER FK → categories | nullable                                                                                                                                                                                            |
| `dtstart`                   | TEXT NOT NULL           | first occurrence, ISO `YYYY-MM-DD`                                                                                                                                                                  |
| `rrule`                     | TEXT                    | bare RFC 5545 RRULE (allowlisted parts, caps); **NULL = one-off on `dtstart`**                                                                                                                      |
| `status`                    | TEXT NOT NULL           | `active / paused / finished` — CHECK enforced (`planned_transactions_status_check`); paused stays visible on the calendar and plan list but is excluded from the prediction, finished never expands |
| `notes`                     | TEXT                    |                                                                                                                                                                                                     |
| `created_at` / `updated_at` | TEXT ISO                |                                                                                                                                                                                                     |

Indexes: `planned_transactions_user_status_idx` `(user_id, status)`,
`planned_transactions_account_idx` `(account_id)`.

### `prediction_models`

Automatic daily prediction artifacts ([ADR-0038](adr/adr-0038-automatic-daily-prediction.md),
guide: [prediction.md](prediction.md)). One current row per scope: one per
owned account plus one all-accounts row (`account_id` NULL). Rows are derived
data; training never touches bank truth.

| Column                                     | Type                  | Notes                                                           |
| ------------------------------------------ | --------------------- | --------------------------------------------------------------- |
| `id`                                       | TEXT PK               | UUID                                                            |
| `user_id`                                  | INTEGER FK → users    | owner                                                           |
| `account_id`                               | INTEGER FK → accounts | NULL = all-accounts; `ON DELETE CASCADE`                        |
| `scope_key`                                | TEXT NOT NULL         | `"all"` or `"account:<id>"`; unique per user                    |
| `status`                                   | TEXT NOT NULL         | `ready / training / failed`                                     |
| `algorithm`                                | TEXT NOT NULL         | `tweedie-daily-v1` (per-direction choice lives in the artifact) |
| `feature_version`                          | INTEGER NOT NULL      | artifact compatibility                                          |
| `data_from` / `data_to`                    | TEXT                  | observed booking span; NULL before first artifact               |
| `day_count`                                | INTEGER               | observed days; NULL before first artifact                       |
| `transaction_count`                        | INTEGER               | booked rows read; NULL before first artifact                    |
| `data_signature`                           | TEXT                  | daily sums + plan/account signature                             |
| `plan_signature`                           | TEXT                  | active plan definition hash                                     |
| `artifact_json`                            | TEXT                  | weights, feature stats, metrics                                 |
| `metrics_json`                             | TEXT                  | internal bake-off metrics                                       |
| `checksum`                                 | TEXT                  | SHA-256 of the artifact JSON                                    |
| `last_error`                               | TEXT                  | last failure                                                    |
| `attempts` / `next_retry_at`               | INTEGER / TEXT        | retry bookkeeping                                               |
| `trained_at` / `updated_at` / `created_at` | TEXT                  | ISO; `trained_at` is NULL before the first artifact             |

Nullable artifact columns let a failed first training attempt exist as a
`failed` row (with `last_error`/backoff) before any model JSON is written.

Unique index: `prediction_models_user_scope_unique` `(user_id, scope_key)`.
Further indexes: `(user_id, account_id)`, `(status)`. A CHECK ties
`account_id IS NULL` to `scope_key = 'all'` and a non-NULL account to
`scope_key = 'account:<id>'`.

### `chat_threads` / `chat_thread_members` / `chat_messages`

Agent chat persistence ([ADR-0033](adr/adr-0033-agent-panel-tool-loop.md)):
conversation threads with invite-based sharing. Message reads/writes go
through [lib/agent/store.ts](../lib/agent/store.ts); every agent route gates
on `roleOf()` (owner from `chat_threads.user_id`, member/invited from the
membership row's `state`).

`chat_threads`:

| Column                      | Type               | Notes                                                                                                             |
| --------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `id`                        | TEXT PK            | UUID                                                                                                              |
| `user_id`                   | INTEGER FK → users | creator = thread **owner**, the only invite/rename/delete role                                                    |
| `title`                     | TEXT NOT NULL      | default `"Neuer Chat"`; auto-filled (24 chars + "…") from the first user turn only while the default is still set |
| `seq`                       | INTEGER            | monotonic per-thread message counter (advanced in the same transaction as the message insert)                     |
| `created_at` / `updated_at` | TEXT ISO           | `updated_at` bumps on new user/assistant messages (tool rows don't count) and renames                             |

Index: `chat_threads_user_updated_idx` on `(user_id, updated_at)` — the
sidebar's newest-first list.

`chat_thread_members` (the owner is never stored here — synthesized in
`listMembers` so the UI shows one roster):

| Column       | Type                   | Notes                                                                                                                                                        |
| ------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `thread_id`  | TEXT FK → chat_threads | **ON DELETE CASCADE**                                                                                                                                        |
| `user_id`    | INTEGER FK → users     | invitee/participant                                                                                                                                          |
| `state`      | TEXT NOT NULL          | `invited` (title-only preview) / `joined` (full read + participate); only those two values are written — a stray value degrades to invited (least privilege) |
| `created_at` | TEXT                   | ISO                                                                                                                                                          |

Unique index: `chat_thread_members_pk` on `(thread_id, user_id)` — makes
re-invites idempotent no-ops, one membership per pair. Plus
`chat_thread_members_user_idx` on `(user_id, state)` for "threads I'm in"
queries.

`chat_messages` — user, assistant and tool rows in one stream; the stored
transcript IS the replayable prompt history (one assistant row per round,
protocol trio restored from `tool_calls`/`tool_call_id` pairing):

| Column                    | Type                   | Notes                                                                                                                                                                                        |
| ------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | TEXT PK                | UUID; deterministic tiebreak in message ordering                                                                                                                                             |
| `thread_id`               | TEXT FK → chat_threads | **ON DELETE CASCADE**                                                                                                                                                                        |
| `user_id`                 | INTEGER FK → users     | **NULL = model-produced** (assistant/tool); user rows carry the author                                                                                                                       |
| `role`                    | TEXT NOT NULL          | `user` / `assistant` / `tool` — **CHECK enforced** (`chat_messages_role_check` in the hand-written DDL; the drizzle `check()` def must stay in sync, see below)                              |
| `content`                 | TEXT NOT NULL          | for tool rows: the JSON tool result (capped at 4000 chars on persist with a ` …[Ergebnis gekürzt]` marker — the same cut the loop applies to its wire copy, shared via `truncateToolResult`) |
| `reasoning`               | TEXT                   | assistant rows: that round's `reasoning_content` trace (display only, never replayed into loop input)                                                                                        |
| `tool_name` / `tool_args` | TEXT                   | tool rows: registry name + raw JSON args (display + debugging)                                                                                                                               |
| `tool_calls`              | TEXT                   | assistant rows: the round's tool calls in exact OpenAI wire JSON — replay material; NULL on legacy rows (they replay as plain text)                                                          |
| `tool_call_id`            | TEXT                   | tool rows: the wire call id pairing the result to its assistant row's `tool_calls` entry; NULL on legacy rows (display-only)                                                                 |
| `created_at`              | TEXT                   | ISO                                                                                                                                                                                          |
| `thread_seq`              | INTEGER NOT NULL       | the per-thread counter snapshot at insert, `threadSeq` — stable display AND loop order                                                                                                       |

Indexes: `chat_messages_thread_sort_idx` on `(thread_id, thread_seq, id)` —
built for exactly the `ORDER BY thread_seq, id` both the message list and the
loop's history use.

Thread deletion cascades members and messages (`ON DELETE CASCADE`);
inviting is deduped by the membership primary key; accepting an invite is a
guarded `invited → joined` transition (never a downgrade).

## Schema creation and migration

No migration files exist. Two functions in [lib/db/index.ts](../lib/db/index.ts)
cover the whole lifecycle ([ADR-0005](adr/adr-0005-code-first-ddl.md)):

1. **`createSchemaSqlite(db)`** — `CREATE TABLE IF NOT EXISTS` +
   `CREATE INDEX IF NOT EXISTS` DDL mirroring the drizzle schema exactly
   ("drizzle-kit push equivalent, code-first"). Runs on first `getDb()`.
2. **`migrateSchema(db)`** — `PRAGMA table_info` introspection +
   conditional `ALTER TABLE ADD COLUMN` for columns added to existing tables
   (`import_batches.rows_updated`, `categories.origin`,
   `categories.usage_count`); re-checked on every `getDb()`.

The drizzle `check()` definitions on `label_rules` and
`prediction_models` exist only for drizzle-kit push parity and must stay in
sync with the hand-written DDL.

### The `prediction_models` rebuild

`prediction_models` is derived cache data. `migrateSchema` drops and
recreates it when the table has NOT NULL artifact columns **or** its DDL lacks
the named `prediction_models_scope_check` marker (the earlier unnamed-CHECK
shape), leaving nullable columns plus the constraint.
Models retrain automatically, so no bank-truth data is affected. The rebuild
is regression-tested in [tests/db-migration.test.ts](../tests/db-migration.test.ts).

### The destructive `label_rules` rebuild

When a `label_rules` table exists but lacks `counterparty_iban` (pre-v1.8.0
shape `(iban, name_key)`), `migrateSchema` **drops and recreates** it. This
was the v1.8.0 breaking change: old learned rules are discarded. Rules are
cheap — they regenerate automatically as users re-assign labels — so a
destructive migration was cheaper than a data-mapping path. The behavior is
regression-tested against a real file DB in
[tests/db-migration.test.ts](../tests/db-migration.test.ts) (see
[testing.md](testing.md)).

## Design decisions and tradeoffs

- **better-sqlite3 over an embedded server or ORM-managed DB** — synchronous,
  fast, zero-admin, perfect for a local single-user app; WAL covers the
  API/worker concurrency within one process
  ([ADR-0004](adr/adr-0004-better-sqlite3-wal-singleton.md)).
- **Drizzle as query builder only** — type safety without a migration
  runtime; the schema is code-first DDL that never drifts from a migration
  folder because there isn't one ([ADR-0005](adr/adr-0005-code-first-ddl.md)).
- **TEXT ISO timestamps** — sortable, debuggable, `substr`-able for month
  grouping; costs a few bytes per row and needs no epoch math.
- **Counters recomputed live** — stored `labels_*` columns exist for the
  history table, but the progress UI reads `COUNT(*) FILTER (WHERE …)` so
  re-pointed rows (fuzzy updates) and background relabels never drift the
  numbers ([ADR-0019](adr/adr-0019-live-batch-counters.md)).

## Glossary of stored values

Verbatim DKB vocabulary stored in these tables is translated in the
[glossary](README.md#glossary) of the docs index.

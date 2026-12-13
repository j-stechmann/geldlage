# Changelog

## v1.27.2

### Security

- **dependency security update clears all `bun audit` findings**: `bun audit`
  reported 106 vulnerabilities (6 critical, 32 high, 59 moderate, 9 low)
  before this release and none after it. The direct runtime fixes are
  Next.js 16.3.3 → 16.5.1 with a matching `eslint-config-next` (critical
  unauthenticated RCE in image optimization for SVG input, plus RCE in
  `use cache` and in `next/og`, image-optimization SSRF, cache poisoning
  and DoS), React/ReactDOM 19.3.1, Zod 4.5.4 → 4.6.7 (memory exhaustion
  while validating oversized constrained collections) and `sharp` 0.35.6
  (librsvg CVE). The unmaintained `expr-eval` 2.0.2 — which carries
  unpatched code-execution and prototype-pollution advisories — is
  replaced by `expr-eval-fork` 3.0.3; the calculator's arithmetic-only
  parser narrowing is unchanged. Dev/test tooling moves to Vitest 4.1.12
  and Vite 8.4.2 (CVE-2026-140097, a dev-server RCE when the server is
  exposed to the network, plus `@vitest/mocker` code-injection and Vite
  fs/middleware fixes), `shadcn` 4.24.1 is now a devDependency, and a
  scoped override pins `@esbuild-kit/core-utils`'s `esbuild` to ^0.25.12
  for the last dev-only advisory. No application behavior changes.

### Changed

- **routine dependency refresh and Bun 1.4.5**: patch/minor bumps across
  the runtime and dev tree (`@base-ui/react`, TanStack Query/Table,
  better-sqlite3 13.2, Drizzle 0.45.4/0.31.11, jose, openid-client, Tailwind
  4.3.5, Prettier, Testing Library, `@types/*`, fast-check), and
  `.bun-version`, the Docker builder image and CI move to Bun 1.4.5.
  `vitest.config.ts` uses `import.meta.dirname` instead of `__dirname` to
  clear a Vite 8.4 warning. TypeScript 7, ESLint 10, Vitest 5, jsdom 31,
  jest-dom 8 and `@types/node` 26 remain deferred to separate updates.

## v1.27.1

### Fixed

- **LLM timeout now starts when generation starts**: `LLM_TIMEOUT_MS` used to
  run from `fetch()`, so time spent queued behind llama-server's single slot
  (and connection setup) ate into the completion budget. Both chat consumers
  (label batches and the agent chat) now share `createLlmDeadline`
  ([lib/llm/deadline.ts](lib/llm/deadline.ts)), which arms the total
  completion budget on the first response frame — the first generated token,
  after queueing and prompt eval — and is cleared on every exit path. Waiting
  before that frame stays bounded by undici's fixed 300 s header/body timers;
  once armed, the deadline remains a total budget rather than an idle timeout.
  Caller cancellation in the agent path stays distinct from a timeout, and a
  non-streaming fallback body timeout now surfaces instead of becoming an
  empty answer.

## v1.27.0

### Added

- **speculative decoding on by default for the pinned model**: `make model-draft`
  downloads the model-specific MTP head (`mtp-Qwen3.8-27B-Q4_0.gguf`, ~1.7 GB)
  from the same pinned repository/revision as the target and records it in
  `.llm-draft`, and `make model` fetches it for the pinned pair when `LLM_SPEC`
  asks for a draft head. `make llm` enables
  `--spec-type draft-mtp,ngram-mod --spec-draft-ngl 0 --spec-draft-n-max 3`
  only when the target is the model `make model` downloaded; the head runs on
  the CPU so it never evicts target layers on an 8 GB card. On the reference
  machine a 20-item app-shaped batch dropped from 432 s to 260 s
  (3.53 → 4.91 t/s decode) with identical labels, and a 40-item re-check
  stayed in the same accuracy band. Custom targets get a matching-head hint
  (`LLM_DRAFT_MODEL=/path/to/matching-head.gguf`) or model-free drafting
  (`LLM_SPEC=ngram-mod`), the `--spec-type` capability probe degrades cleanly
  on older llama.cpp builds, and existing installs are offered the missing
  download interactively. See [README.md](README.md) and
  [docs/operations.md](docs/operations.md).

### Changed

- **LLM thread flags are opt-in**: `LLM_THREADS` / `LLM_THREADS_BATCH` are
  empty by default so llama.cpp auto-detects; set them with a plain `=` in
  `Makefile.local` on the reference box (measured neutral there).
- **CI validates the Makefile**: a new `check-makefile` target dry-runs the
  `model`, `model-draft`, and `llm` recipes and checks them with `bash -n`, so
  Makefile changes are covered even though the runner has no llama-server or
  model.

## v1.26.0

### Added

- **import progress survives a reload**: a full page load now bootstraps the
  newest active import/labeling batch and the last 24 hours of terminal
  outcomes from `GET /api/imports/current`, so the bottom-center progress pill
  reappears after a reload or in a new tab, and a completion/failure that
  landed while the page was away is announced once. Versioned, per-identity
  browser storage (keyed by a hash of the OIDC issuer + subject, never the
  recyclable `users.id`) dedupes replayed toasts and persists dismissals for
  the current run; a fresh browser suppresses old success toasts and surfaces
  only the newest actionable outcome (a failure, or a completion with rows still
  missing a category). The history row can re-open the pill ("Fortschritt
  anzeigen"), the active minimize control states that the import keeps
  running, stale replayed toasts carry their relative age, a failing status
  poll backs off instead of retrying at 1 Hz, the card badge stays compact so
  the filename keeps its width (the long stage/re-run copy lives in the card
  description and the pill), and the missing-category count singularizes as
  "1 Zeile ohne Kategorie". The pill
  centers clear of the desktop agent dock, reserves its measured height in the
  page, lifts and shifts the toast stack clear of the dock (top-center while
  the full-screen mobile dock is open), shows a dismissible loading state, and
  moves focus when shown or hidden. Retrying exhausted labels re-points owning
  completed or failed batches (clearing a stale failure) so an already-observed
  pill resumes instead of showing a stale terminal count; the history endpoint
  returns the latest 50 rows plus up to 50 oldest and 50 newest active batches so an older stuck run
  stays restorable. A completion with rows still missing a category uses a
  warning toast instead of green success, an unknown-status hint is session-only
  in the active pill/card but stays visible on the persisted history row, and a
  label/rule re-run announces
  "Kategorisierung abgeschlossen" without repeating the original import
  counts when the browser knows the prior completion. Persisted/upload errors render in German:
  known messages are mapped, and unrecognized details fall back to a generic
  sentence (the raw detail stays in the server log). The `/imports` dropzone
  shares the global CSV-extension guard. See
  [docs/frontend.md](docs/frontend.md) and
  [ADR-0039](docs/adr/adr-0039-import-progress-restore.md).

### Fixed

- **identity-safe route sessions**: `requireSession` now also verifies that a
  stateless JWT's `uid` still belongs to its `(issuer, subject)` row, so an
  old cookie that survived a fresh-start wipe cannot read or write the new
  owner of a recycled `AUTOINCREMENT` id; the import bootstrap's uid-scoped
  rows and issuer+subject-scoped `storageId` therefore always agree.
- **import restore hardening**: a history restore replaces a stale terminal or
  older live per-batch cache instead of dismissing the wrong completion epoch;
  a cross-tab acknowledgment suppresses only the duplicate toast, not this
  tab's cache invalidations (the visible terminal card is still announced once
  through the pill's live region); acknowledgment markers are trimmed by
  action time and every outcome the bootstrap still returns is re-touched, so
  a just-acknowledged older outcome cannot be evicted and replayed on every
  load; same-millisecond `completed`/`failed` transitions are distinct
  acknowledgment markers; the partial active-import index is rebuilt when
  its status predicate changes; and an unrelated dismissal write no longer
  re-adds a removal tombstone another tab cleared, so a concurrent
  "Fortschritt anzeigen" cannot be undone by a stale snapshot.
- **startup schema setup**: the boot hook no longer repeats the idempotent
  schema migration after `getDb()` already created the tables and ran it, so
  the legacy-user scan is not paid twice per production process.
- **import restore race and isolation hardening**: a local upload whose 202
  starts polling in the same commit as discovery is still announced as live
  news instead of being silently acknowledged as first-visit history; label
  retry and rule-apply re-points only mutate batches owned by the acting user,
  even when a corrupt transaction link crosses identities.
- **toast theming**: the import toaster's layout-only `--width` style is
  merged with Sonner's themed surface variables instead of replacing them, so
  every toast keeps the app's popover background, border and radius.
- **import UI review nits**: non-failed history rows no longer show a stale
  red error line, the missing-error fallback is a full sentence, and label
  deletion re-points are user-scoped like retry and rule apply.
- **acknowledgment marker parsing**: a raw unknown status containing a colon
  can no longer be mistaken for the marker separator, so a real transition is
  not silently treated as already acknowledged.

## v1.25.0

### Added

- **automatic daily prediction**: the dashboard now always shows a two-month
  daily forecast trained on the user's own booked transactions. Each owned
  account gets its own model plus one all-accounts model per user; imports,
  plan edits and account changes enqueue automatic retraining, and a missing
  model falls back to the daily baseline instead of hiding the overlay. Plans
  are residual-excluded from training and added exactly on their dates; booked
  future rows move the balance projection and are exposed per month as
  `bookedFuture` (used for prediction-only cashflow months), while category
  shares are computed live. Training starts with 28 observed days, including partial
  months, and is CPU-only/TypeScript with no new runtime dependency. See
  [docs/prediction.md](docs/prediction.md) and
  [ADR-0038](docs/adr/adr-0038-automatic-daily-prediction.md). Closes #118.

### Removed

- **planned-only forecast**: `computeForecast`,
  `GET /api/plans/forecast`, `ForecastResult`, the “Geplant einblenden”
  toggle, its summary card and the forecast-specific tests/docs were removed.
  The dashboard prediction is now always on.

## v1.24.3

### Fixed

- **agent — chat composer grows with the draft**: the message composer is a
  textarea again instead of a fixed single-line input, so a long or
  multi-line draft stays visible as it wraps instead of disappearing past
  the edge; Enter still sends, Shift+Enter inserts a newline, and IME
  composition is still excluded. The box is measured before paint in a
  layout effect and resets to `auto` before applying `scrollHeight`, so
  deleting text shrinks it again; the 1px border is compensated (a
  `border-box` height includes what `scrollHeight` leaves out), so a fitting
  draft no longer shows a scrollbar, and the `max-h-40` cap turns longer
  drafts into an inner scrollbar. A `ResizeObserver` re-measures the
  re-wrapped draft when the resizable dock or the window re-flows it
  (height-only writes are ignored, so the cap's scrollbar cannot oscillate).
  jsdom regression tests cover growth, shrink, the border compensation,
  Enter-to-send and Shift+Enter, plus the width re-measure;
  `docs/frontend.md` is updated. Closes #109.

## v1.24.2

### Fixed

- **dashboard — readable x-axis on the Top-Ausgabenkategorien chart**: the
  category chart no longer hides its x-axis. Ticks snap to the
  `1/2/2.5/5 × 10ⁿ` euro ladder, are pre-thinned to the measured card width
  and formatted label width, and the data maximum is appended as the final
  tick so the longest bar normally ends on a label; a round tick the maximum
  would overlap (`1.000 €` / `1.001 €`) is dropped instead. The domain stays
  pinned to the data maximum, so the bars keep their full width. While the
  axis describes Ist money alone, every tick also prints its share of the
  filtered Ist total on a second line (`2.000 €` / `25 %`); false
  `0 %` / `100 %` roundings read `<1 %` / `>99 %`, on the axis and in the
  tooltip. Once planned bars share the axis only euros render, because Ist
  rows and planned-only rows divide by different totals (filtered period vs.
  the 12-month forecast horizon). The y-axis pins `interval={0}` so the
  visible x-axis cannot thin the 12 category labels, the axis height stays at
  the two-line size whenever Ist data exists (no reflow when the overlay
  loads), both axes use the themed muted-foreground colour, a
  non-finite/non-positive domain falls back to the empty state instead of
  handing Recharts `[0, Infinity]`, and a maximum whose label is wider than
  the plot degrades to the origin tick. Tooltips name the share basis
  explicitly and print each stacked segment's amount exactly once.
  `ChartContainer` gained an optional `onResize` pass-through so the chart can
  measure its own width; no other chart changes behaviour. Docs and
  regression tests updated. Closes #108.

## v1.24.1

### Fixed

- **planning — short-month due dates clamp to month end**: monthly and
  yearly `BYMONTHDAY` anchors that a month cannot hold (positive days 29–31)
  now fire on the month's **last day** instead of skipping that month, so
  money due on the 31st no longer disappears in February. A monthly
  `BYMONTHDAY=31` rule yields Jan 31, Feb 28/29, Mar 31, Apr 30, …; a yearly
  `BYMONTH=2;BYMONTHDAY=29` fires every year (Feb 28 outside leap years); a
  yearless `YEARLY;BYMONTHDAY=31` fills all 12 month ends. Anchors that clamp
  to the same month end collapse to one occurrence, `COUNT` counts the
  clamped dates and `UNTIL` includes a clamped month end on or before its
  day; `INTERVAL` and `BYMONTH` keep their phase/filter semantics. The clamp
  lives in the shared recurrence engine (ADR-0035), so the calendar, plan
  list next-date, dialog preview, forecast and read-time matching all
  inherit it — read-time expansion also changes already-stored plans (a
  `COUNT`-bounded plan can end sooner). Only plain day-of-month rules clamp:
  `BYDAY`/`BYSETPOS` intersections, raw `DAILY`/`WEEKLY` `BYMONTHDAY`
  filters, rules whose day comes from `DTSTART`, and legacy/corrupt rows
  carrying parts `validateRrule` rejects keep RRULE semantics. The plan
  dialog explains the rule for monthly and yearly day fields, the
  repetition badge names the month-end clamp, and the agent tool
  description plus ADR-0035/planning/api/testing docs are updated.
  Closes #104.

## v1.24.0

### Changed

- **planning — paused plans are excluded from the forecast**: the 12-month
  projection, monthly planned sums, category shares and the forecast summary
  card now count **active** plans only. Pausing a plan keeps it visible on
  `/calendar` and `/plans`, and `GET /api/plans/occurrences` still expands and
  matches paused occurrences; only the forecast drops their future amounts.
  The forecast applies the status filter _before_ read-time matching, so a
  paused occurrence cannot consume a booked row an active plan still needs
  (which would leave the active occurrence unmatched and count its money on
  top of the real booking). Already-booked future rows still move the balance
  line. The calendar and forecast can therefore disagree about which
  occurrence owns a booking when paused and active plans compete; the
  forecast deliberately prioritizes active plans. Docs, UI copy, the agent
  tool descriptions and ADR-0035 explain the rule; regression tests cover
  paused income/expenses/categories, active-match priority and the
  past-horizon edge. Closes #96.

## v1.23.0

### Added

- **planning — split `/planung` into `/calendar` and a searchable,
  server-paged `/plans` list**: the combined planning board becomes two
  top-level views. **`/calendar`** is the full-width plan/booking calendar
  with the existing chip semantics (planned / booked / nicht gebucht /
  überfällig) and error/far-window handling; its planned chips edit through
  the shared plan dialog, "Plan anlegen" still starts a new plan there, and
  a failed plan-list read keeps the calendar usable while chip clicks
  refetch instead of editing stale data. **`/plans`** is a compact plan
  table (20 rows/page, sticky header) with a debounced search over
  counterparty/purpose/notes/account/category (case-insensitive beyond
  ASCII via the registered `search_fold` SQL function; LIKE metacharacters
  are literal), a status filter (Alle/Aktiv/Pausiert/Beendet) and row
  actions (edit, pause/activate/finish, delete with confirm).
  `GET /api/plans` accepts `q`, `status`, `page` and `pageSize` (capped at
  100); an unknown status is a 400 instead of an unfiltered read, calls
  without paging params keep the full-list contract for the calendar and
  matched-plan lookups, and the count query skips the `nextDueDate`
  recurrence walk for rows outside the returned page (`includeNextDue=0`
  opts the lookups out entirely). `/planung` redirects to `/plans` so
  existing links and bookmarks keep working; the nav gains Kalender and
  Planung entries (mobile nav inherits them). The 12-month forecast summary
  moved from the planning board to the dashboard, where it renders as a
  card behind "Geplant einblenden" and keeps the last figures readable
  under a failed background refetch.
  Tests: plans-api (paging, filters, search folding/escaping, status
  validation, safe page/offset), plans-list (empty vs. filtered, placeholder
  and refetch guards, page follow, reset), plan-calendar-view(+chip),
  plan-dialog-onsaved, dashboard forecast card. Docs: frontend.md,
  planning.md, api.md, testing.md, README.

### Fixed

- **plan search treats `%`/`_` literally** (`GET /api/plans`, and the
  identical helper now backs the transactions search): drizzle's `like()`
  cannot emit an ESCAPE clause, so the shared `likeEscaped` helper matches
  with an explicit `ESCAPE '\'` instead of letting user input act as a
  wildcard.
- **paging — unsafe `page`/`pageSize` values no longer reach SQLite**:
  `/api/plans` (and the transactions list, previously `Number.isInteger`)
  reject values outside the safe-integer range and clamp the paging window,
  so a huge requested page cannot bind an out-of-range REAL and 500.
- **agent-tools test — `this_month` fixtures are date-independent**: the
  category-totals test seeded `dayFromToday(-1/-2)`, which on the 1st/2nd of
  a month falls into the previous month; the fixtures now anchor on the
  first of the month.

## v1.22.0

### Added

- **planning — turn a booked transaction into a planned transaction**
  ("In Planung umwandeln"): the expanded detail row of **booked** rows in
  the transactions table gains a convert button, and the `/planung`
  calendar's bank chips open an action dialog ("Buchung ansehen" deep
  link plus the convert entry for Gebucht chips — "Nicht gebucht"
  rows/chips carry no affordance, the matching engine pairs only Gebucht
  rows). The plan dialog gains a create-mode **prefill**: direction from
  the amount sign, counterparty/purpose/account/category mapped from the
  source, and a monthly recurrence guess (`FREQ=MONTHLY;BYMONTHDAY=` day
  of the booking — builder-ownable so an untouched save stores the rule;
  day ≥ 29 keeps the existing short-month hint; a non-ISO source date
  degrades to an empty one-off draft). A booking the read-time match
  already claims offers **"Plan bearbeiten"** for that plan instead of a
  duplicate-producing convert: the new `useMatchedPlanForTx` reverse
  lookup queries the ± posting-drift occurrence window around the
  booking date and holds the affordance disarmed across stale-cache
  serves and failed plan-list reads (keyed on `isFetching`, not
  `isStale`). No linkage is stored and transactions are untouched —
  future occurrences pair up read-time via the matching engine.
  Tests: plan-dialog-prefill (form mapping + dialog render),
  transactions-table-convert (affordance wiring, matched-row edit switch,
  the failed-plans/stale-cache holds, no occurrences call for pending
  rows). Docs: planning.md frontend section updated.

### Fixed

- **dev-oidc — `make dev` no longer fails on the very first boot of a
  fresh machine**: `scripts/dev-oidc-provision.ts` gated its API calls
  only on `/-/health/ready/`, which returns 200 while Authentik is still
  applying the system blueprints that create the default flows and scope
  property mappings — the first look found an empty list, the script
  died (and the make target tore the stack down), every later run passed.
  The blueprint-managed lookups (implicit-consent authorization flow,
  default invalidation flow, openid/profile/email scope mappings) now
  poll until the object appears (2 s interval, 120 s deadline),
  `apiList` throws on non-200 instead of exiting so a transient API
  hiccup is retried as "not yet", and a genuinely absent object still
  fails the run — now naming what it waited for.

## v1.21.0

### Added

- **planning — geplante Transaktionen (calendar, matching, forecast)**:
  future money becomes plannable — recurring (full RFC 5545 RRULE via the
  `rrule` package) or one-off plans live in a new virtual
  `planned_transactions` table and **never touch `transactions`**
  (dedupe/labeling/snapshot machinery unchanged, ADR-0035). New
  `lib/planning/` (recurrence validation allowlist + noon-UTC expansion,
  read-time greedy occurrence matching vs. booked rows with
  erwartet/überfällig/gebucht states — no stored matches, forecast on a
  third analytics scope in `GET /api/plans/forecast`), new routes
  `/api/plans` (+`/[id]`, `/occurrences`, `/forecast`), a `/planung` page
  with the ReUI EventCalendar (Base UI twin, copy-and-own under
  `components/reui/`), a full RRULE builder dialog with live next-dates
  preview (same engine as the server), and a forecast summary card. The
  calendar also renders REAL bank transactions carrying a Buchungsdatum —
  booked (washed `•`) and pending `Nicht gebucht` (dashed hollow `◌`; fed
  by a new `GET /api/transactions/calendar` window endpoint) —, month view
  is the default, all dialog dropdowns display their chosen label (Base UI
  `items` maps), and `UNTIL` forms are normalized (rrule only parses compact
  datetimes; dashed forms compacted, and every sub-noon UNTIL — date-only,
  midnight, `06:00Z` …, floating no-Z included — lifted to noon so the
  final day stays included; also at read time, lifting pre-fix stored
  rules), and validated rules must yield an occurrence within the bounded
  next-date ladder (five rungs, closing rung ≥ the Gregorian 400-year
  cycle — sparse-but-live rules like leap-day yearly are
  creatable, dead rules rejected). Bank chips deep-link to the transactions table
  (`?tx=<id>`; `GET /api/transactions` gained an `id` param —
  `queryTransactionById`, a user-scoped single-row lookup bypassing filters
  and pagination that also shares the row projection with the list query —
  the table queries exactly that row, then expands, highlights and scrolls
  to it; render-time focus adjustment, jsdom-tested). The dashboard's "Geplant einblenden"
  planned-vs-actual mode (dashed
  projection line, stacked planned cashflow/category bars, projected
  horizon balance). The agent's read-only query DSL catalog (ADR-0034)
  gained `planned_transactions`. Tests: RRULE validation/expansion,
  matching tolerances + greedy determinism, forecast oracle to the cent,
  plan API routes; vendored ReUI sources are lint-ignored
  (eslint.config.mjs). Docs: new planning.md + ADR-0035, data-model/api/
  frontend/analytics/testing updated.
- **agent — the LLM can now manage plans (CRUD)**: four new tools
  (`list_plans`, `create_plan`, `update_plan`, `delete_plan`) call the
  same user-scoped planning service as the REST routes (ADR-0036 — first
  write tools; ADR-0033's read-only stance lifted domain by domain).
  `list_plans` returns compact, capped summaries with the computed
  `next_due_date` (the query DSL cannot expand RRULEs); `update_plan`
  patches single fields incl. pause/finish via `status`. snake_case tool
  surface both ways (ADR-0034 naming), loud unknown-field rejection,
  `PlanValidationError` codes folded into `code: message` tool errors the
  model self-corrects from; deletes stay prompt-guarded (resolve ids via
  `list_plans`/`query_data` first, confirm in chat, prefer
  `status: finished`; system prompt gains a registry-gated plan rules
  block). Tests: agent-plan-tools (validation passthrough, cross-user
  isolation, patch semantics, capped summaries, registry/prompt wiring).
  Docs: ADR-0036, planning.md agent-access section, ADR index.

### Fixed

- **planning review follow-ups**:
  `planned_transactions` is now in `adoptLegacyIssuer`'s child tables — the
  legacy-rebrand merge (legacy user + JIT-created duplicate) previously
  died on `DELETE FROM users` with a FK violation (and aborted boot)
  whenever the duplicate workspace held a plan; the agent-chat tables
  (ADR-0033) carry the same `users(id)` FK and had that exact gap since
  their own introduction — they are on the list now, plus a pre-merge
  delete of clashing `chat_thread_members` rows (the duplicate's
  membership is dropped when the surviving identity already holds one on
  the shared thread) (regression-tested);
  `GET /api/plans/occurrences` bounds the window to ±60 months of today
  (`window_too_far`, 1826 d = the forecast horizon cap) — rrule expansion
  walks from `dtstart` occurrence-by-occurrence (no seek), so far-future
  windows could block the event loop ~0.6 s per DAILY plan
  (window-cap arithmetic also no longer relies on overflowing 4-digit ISO
  `isoDatePlus` near year 9999; regression-tested); unplanned-looking bank
  chips (no counterparty/purpose) on the /planung calendar no longer fall
  back to the word "Geplant" — they read "Buchung"; the /planung page
  surfaces failed plan/calendar/forecast reads with the dashboard's
  ErrorState + retry instead of rendering as silent empty states; the
  Top-Ausgabenkategorien tooltip no longer presents the Ist-period share
  behind a planned-only amount (the planned segment entry prints its
  supplement alone); the plan list's Wiederholung badge states the engine's
  real cadence for yearless YEARLY rules (BYMONTHDAY ⇒ "jedes Monats",
  plain BYDAY ⇒ "jeden <Tag>" — both used to read as a lying "jährlich";
  INTERVAL > 1 is part of the text, BYDAY+BYMONTHDAY intersections fall
  back to the raw rule); an "Alle" (INTERVAL) beyond 100 in the plan dialog
  disarms the dialog with an inline error instead of a green preview
  followed by a save-time 400; the next-date ladder gained a closing rung
  (147,000 d ≥ one Gregorian 400-year cycle) — live rules whose gaps can
  exceed the early rungs (e.g. `YEARLY;INTERVAL=100`) previously read as
  "no future dates" after their first occurrence passed (and even failed
  creation for far-out first occurrences); the plan dialog pre-checks the
  server's BYTE text caps inline (the browser maxLength counts characters
  only, so e.g. a 128-character umlaut name hit a save-time 400 —
  purpose/notes gain their maxLengths, shared constants live in
  `lib/planning/limits.ts`); the plan card's muted line no longer renders
  a dangling " · " for the category shown in the chip row; the forecast's
  all-accounts anchor caveat (single latest snapshot _batch_, inherited
  from the analytics balance KPI — understates multi-account users, exact
  when account-scoped) is now documented in planning.md; raw-RRULE edits
  in the plan dialog are validated with the exact server-side
  `validateRrule` pass — an invalid raw rule disarms the dialog inline
  (same surface as a builder-mode error) instead of staying saveable until
  the save-time 400 toast, and the Wiederholung select tracks the raw
  text's FREQ, so clearing the raw RRULE (→ one-off plan) reads as
  "Einmalig" instead of the stale pre-edit frequency; the deep-linked
  transactions focus view (`?tx=<id>`) disables its pager — the id lookup
  ignores page state, so the controls were clickable no-ops around a stale
  "N / 1" indicator that now reads "Fokus"; the dashboard's "Geplant
  einblenden" surfaces a failed forecast read with the ErrorState + retry
  pattern instead of silently dropping the overlay;
  `GET /api/transactions/calendar` gained the same ±60-month window
  distance cap as `GET /api/plans/occurrences`, so the two /planung window
  reads fail together under their shared ErrorState (regression-tested);
  the plan dialog's create/update fan the mutation out to the planning
  caches (`invalidatePlans`) — the dialog path was the one mutation entry
  point without the fan-out, and with the app's `staleTime` +
  no-refetch-on-window-focus the board, calendar chips, forecast card and
  dashboard overlay kept showing pre-mutation data until the affected
  queries remounted (regression-tested); a stored ordinal BYDAY the
  Wiederholung picker can't display ("−2SU" … — beyond the picker's
  1–5/"letzte") routes to the raw-authoritative RRULE field instead of
  rendering an empty pattern select, and "5." (5th weekday) became a
  picker item so stored 5FR plans display their pattern (round-trip and
  faithfulness-gate tested); planning.md's next-date ladder description
  matches the shipped five rungs (400 → 147 000 days); the next-date
  ladder clamps its rung ends at the last storable ISO date (`9999-12-31`)
  — for late-9999 dtstarts the unclamped ends crossed into toISOString's
  extended-year form (`+010001-…`), truncated into Invalid Dates and made
  every rung answer "no occurrences" (live rules were falsely rejected at
  creation; occurrences beyond the storable range now honestly read as
  none, and the rungs stop widening once clamped — regression-tested),
  and the plan dialog's next-dates preview stops on an unchanged date
  instead of repeating the same chip when its cursor leaves the storable
  range; occurrence category enrichment (occurrences route + forecast
  planned categories) is user-scoped like every other planning read —
  category ids are globally unique so today's rows are unaffected, but the
  name/color resolution no longer leans solely on the write-path
  ownership checks; the Wiederholung badge stays truthful for
  raw-RRULE-only shapes where a bare frequency word would hide a narrowing
  BY\* part — DAILY with BYDAY/BYMONTHDAY/BYMONTH (e.g.
  `FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR` = werktags, `DAILY;BYMONTHDAY=1` =
  am 1. jedes Monats — the engine honors both verification-tested, the
  badge used to read "täglich"), WEEKLY with BYMONTHDAY/BYMONTH
  (`BYMONTHDAY` is RFC-forbidden on WEEKLY yet engine-honored),
  MONTHLY with BYMONTH (`MONTHLY;BYMONTH=2;BYMONTHDAY=1` = once a year,
  badge used to read "monatlich"), and BYSETPOS now escapes before the
  COUNT/UNTIL suffix is composed onto wording that ignored it
  (`MONTHLY;BYSETPOS=-1;BYDAY=MO;COUNT=5` must not read "am 1. Mo, 5×") —
  all verified shapes fall back to the raw rule (regression-tested); the
  deep-linked transactions focus view also disables its column-header sort
  buttons — only the sort dropdown was disabled, so a header click silently
  mutated the sort that applies again after leaving focus mode; the owned
  `components/ui/calendar.tsx` + `ui/popover.tsx` copies import `cn` from
  `@/lib/utils` like the rest of the owned code (the `cn` dependency
  remains for the lint-ignored vendored reui tree); `list_plans` rejects
  unknown arguments loudly like the write tools instead of silently
  answering the unfiltered list (a `{"status": "active"}` attempt would
  have read back as "your active plans" — plain no-args calls stay valid);
  the forecast hook serves no cross-account placeholder data — with "Geplant
  einblenden" on, an account-filter switch now blanks the projection
  figures/overlay until the differently scoped read lands instead of
  keeping the previous account's numbers on screen (regression-tested; the
  calendar's stale-while-loading visibility is unchanged); the
  Top-Ausgabenkategorien tooltip no longer prints a noise "0,00 € geplant"
  line under every row while the forecast toggle is off — the planned bar
  series now stays unmounted then, because recharts keeps tooltip entries
  with `value != null` and the rows' 0-value planned field passed that
  filter (the toggle-on path already normalized 0 → undefined; same
  series-visibility gate as the cashflow and balance overlays); the
  deep-linked focus mode trims its `tx` param before the id lookup and the
  row match — a hand-edited URL with padded whitespace fetched the right
  row (the server trims) but failed the row.id comparison, leaving the
  highlight and expansion silently dead (whitespace-only params now fall
  back to the filter pipeline exactly like the server; regression-tested);
  an explicit `TZID=` RRULE part is now rejected loudly (`unsupported part:
TZID`) instead of silently stripped — rrule's string parser never carries
  it into `origOptions`, so the part-level check could not see it and the
  rule would have stored as if the part were never written (the tool
  descriptions' "everything non-allowlisted is rejected" claim is now
  literally true; regression-tested); same-snapshotDate snapshot batches
  (two accounts imported on one day, a same-day re-import) anchor the
  balance KPI and the forecast deterministically — freshest import wins
  (`createdAt`, then `id`) instead of unordered-select scan-order luck, and
  both scopes apply the identical `isLaterAnchor` rule so the balance KPI
  and the forecast starting balance can never name different snapshots for
  the same user (regression-tested); the plan dialog treats duplicate
  BY\*-list tokens as one token — RFC list parts are unordered and
  duplicate-free, but rrule preserves dups through parse and
  serialization, so a stored `BYDAY=MO,MO` used to route raw forever and
  carried its noise into badges; it now maps into the builder and a save
  rewrites it dup-free (regression-tested).
- **planning review follow-ups round 2**:
  the balance KPI and the forecast share the complete snapshot-anchor rule
  — `latestAnchor` ignores snapshots dated **after** today, exactly like
  `computeForecast`'s candidate filter. A future-dated Saldo line (an
  export holding future-dated bookings priced into the balance) anchored
  the KPI while the forecast rejected it, stranding the two scopes on
  different balance models (regression-tested on both sides; the
  no-snapshot fallbacks stay conceptually different — engine pseudo
  balance cumulated from zero vs. forecast Σ booked ≤ today — and both
  comments now say so instead of overclaiming); the plan dialog prefills
  the end condition (COUNT/UNTIL) and interval into rules that route raw
  (BYSETPOS, unknown FREQ) — a later genuine frequency switch resumed the
  builder from EMPTY_FORM defaults and silently dropped the stored end
  condition on save, while rules routing raw through the _late_
  (unfaithful-mapping) path kept theirs for the same switch
  (regression-tested); a deep-linked transactions focus view whose
  referenced row is gone (deleted, stale id) reads "Transaktion nicht
  gefunden (ggf. gelöscht)" instead of the generic no-data listing under
  the "nur diese Transaktion" badge (regression-tested); the plan dialog's
  fields disable while a save is in flight — typing during the request
  kept edits that the dialog then silently discarded once the successful
  save closed it (footer buttons stay enabled so cancel always works); the
  plan calendar names its window state `calendarWindow` instead of
  shadowing the `window` global.
- **plan routes reject unknown body fields** (`unknown_field`, service-level
  in `validatePlanInput`): a typo'd key ("accountid", "amountCent") in a
  POST/PATCH body was silently dropped — the plan was created/updated
  without exactly that field and read back as a successful mutation. The
  agent tools enforced this at their snake_case arg boundary already; the
  REST boundary now fails the same way (regression-tested).

## v1.20.0

### Changed

- **dashboard — balance timeline promoted to full-width hero chart,
  Monatssaldo dropped**: `Monatssaldo` and `Monatlicher Cashflow` both
  visualized the same per-month net data (once as a standalone bar chart,
  once as the net line inside the cashflow chart), so the standalone chart
  is removed and `Kontostand über Zeit` moves to the top of the dashboard
  as a full-width hero chart (`@min-[1024px]:col-span-3`) (#86). Frontend:
  chart order is now Balance → Cashflow → Top Categories; `SavingsChart`,
  `savingsConfig` and `fullMonth` deleted, `BalanceChart` spans 3 columns
  (components/analytics-charts.tsx). Engine/API: the savings-history query,
  the `SavingsHistory` interface and the `savingsHistory` field of the
  analytics response are removed (`buildTimeScopedWhere` kept — it still
  scopes the balance timeline; lib/analytics/engine.ts). Tests: the
  savings-history fixture suite is gone; the layout regression now asserts
  the hero chart's `@min-[1024px]:col-span-3`. Docs updated (ADR-0022 left
  as historical record).

## v1.19.1

### Security

- **docker — node base image pinned to `node:24.22.1-bookworm-slim`**
  (CVE-2026-111497, HIGH: out-of-bounds write in Node's bundled Brotli
  decoder, remote code execution possible when app code decompresses
  attacker-controlled `Content-Encoding: br` payload — exposure here is
  `undici`/`fetch` fetching external content, e.g. the `/api/llm/*` calls).
  Both Dockerfile stages (`builder` and runtime) previously used the
  floating `node:24-bookworm-slim` tag, so an image built or layer-cached
  before the 2026-10-21 Node.js security releases contained a vulnerable
  24.x runtime. Now pinned to 24.22.1 (first 24.x with the fix; the in-file
  comment records why, Dependabot continues to raise minor/patch bumps on
  top of the pinned tag). No application code changes.

## v1.19.0

### Added

- **agent — `calculator` tool for arithmetic in chat**: the agent can now
  evaluate arithmetic expressions (Grundrechenarten, `^`, parentheses,
  decimal fractions — where `%` is the division remainder, modulo, NOT a
  percent sign; percentages are formed via multiplication/division) through
  a third registered tool (`calculator`,
  lib/agent/tools/calculator.ts) instead of doing multi-step money math in
  its prose — cent→euro conversion, subtotal splits and percentage
  arithmetic become verified computations. The tool is stateless and
  user-independent (no money data flows through it; `ctx.uid` scoping is a
  no-op by design). Evaluation runs through expr-eval's own parser — never
  `eval`/`Function` — narrowed to pure arithmetic: the parser instance's
  non-arithmetic operator groups, built-in functions and constants are
  pruned (expr-eval otherwise ships `random()`, `PI`, comparisons, string
  concatenation etc. with no opt-out), so variables, function calls, and
  comparisons all reject; non-finite results (division by zero →
  `Infinity` under JS arithmetic) are refused rather than handed back as
  a believable number. Registry-only wiring:
  `agentTools` (lib/agent/tool-registry.ts) gained one entry — wire format,
  dispatch and the system prompt's tool list derive from the registry, so
  no changes in the loop, executor, route or UI. Covered in agent-tools
  tests (wire shape, precedence/parentheses, decimals, invalid args and
  non-finite rejection).

## v1.18.1

### Fixed

- **dropdown popups — labels no longer overflow into the check mark**: the
  transaction table's column dropdown pinned its popup to the trigger
  button's width (`w-(--anchor-width)`), so long single-word column labels —
  `Verwendungszweck`, `Mandatsreferenz`, `Kundenreferenz` — could neither
  wrap nor shrink below their intrinsic width and rendered underneath the
  absolutely-positioned check icon (`right-2`). `DropdownMenuContent`
  (`components/ui/dropdown-menu.tsx`) now grows with its content (`w-max`),
  floored at `max(var(--anchor-width), 8rem)` so trigger-shaped menus are
  unchanged, and is capped at Base UI's available viewport space so very
  long menus can't leave the screen. It also reserves the scrollbar gutter
  (`[scrollbar-gutter:stable]`): `w-max` sizes the popup before a scrollbar
  appears, and Firefox (unlike Chromium) then squeezes item content by the
  scrollbar width, pushing long labels into the check icon again in tall
  scrollable menus. Covers the same latent bug in the filter bar's category
  dropdown. On overlay-scrollbar platforms (macOS, Firefox macOS) the
  gutter reservation has no effect.

- **agent panel — page width responsiveness with the dock open**: the docked
  chat was a fixed 280–720 px column next to `<main>` without `min-w-0`, so
  once the dock took enough width the flexible column refused to shrink below
  its content's intrinsic width and the page overflowed with a horizontal
  scrollbar instead of reflowing — resizing the window looked frozen. `<main>`
  now carries `min-w-0` and is a Tailwind `@container`: the page grids (KPI
  row, dashboard charts, transaction detail list, imports page) moved from
  viewport breakpoints (`sm:`/`lg:`) to container queries
  (`@min-[640px]:`/`@min-[1024px]:`) — same intent, but these measure
  `<main>`'s content
  box and thus fire ~2rem (px-4) later than the old viewport thresholds —
  so content reflows against the width
  actually left of the dock. The dock itself is additionally capped at
  `100vw − 320px` — a persisted 720 px can no longer squeeze the page to a
  sliver on a small window (window resizes re-apply the cap with no listener
  and leave the persisted width untouched; drag/keyboard resize clamp to
  and commit the same limit, so the persisted width follows the user's
  last interaction).

## v1.18.0

### Added

- **transactions — expandable detail row**: every row gets a chevron toggle
  column; clicking the row (or the focusable chevron button, with
  `aria-expanded`) opens an inset panel below it with the full values as a
  definition list — full Vertragspartner and Verwendungszweck
  (`whitespace-pre-wrap` for structured multi-line SEPA purposes), mono
  IBAN/Gläubiger-ID/Mandats-/Kundenreferenz (hidden when empty), plus
  Typ/Konto/Kategorie. Accordion semantics (one expanded row at a time);
  expansion resets on page/sort/filter change; text-selection drags and
  double-clicks don't toggle the row
  (`hooks/use-row-activation.ts`); the `Kategorie zuweisen` button no
  longer toggles the row; the native Verwendungszweck tooltip was removed
  (superseded by the detail row).

### Fixed

- **transactions — hydration mismatch on column visibility**: the persisted
  column config was read from `localStorage` inside a lazy `useState`
  initializer, so a changed config diverged from the SSR HTML and broke
  hydration. Column visibility now lives in a module-level
  `useSyncExternalStore` store (`components/table-columns.ts`) with a fixed
  server snapshot — the browser picks up the persisted config right after
  hydration. Cross-tab `storage` events sync columns across tabs (new), and
  failed `localStorage` writes (Safari private mode, quota) fall back to an
  in-memory override so the toggle keeps working.

## v1.17.0

### Added

- **query_data — read-only query DSL for the agent**: the agent can now ask
  arbitrary read-only questions about the user's financial data through a
  flat JSON query tool instead of only the one preset
  (`get_category_totals`). Freedom and safety are separated by design: the
  model freely picks table/column/filter/aggregation combinations, while a
  whitelist catalog (tables, columns, join edges, value kinds) is the only
  source of identifiers — the compiled statement is one SELECT whose
  identifiers render from catalog constants and whose values are bound
  parameters; `user_id = <session uid>` is forced into the WHERE and into
  every join's ON clause and `user_id` is not an addressable column.
  Reads run through a second better-sqlite3 connection opened
  `readonly: true` (+ `PRAGMA query_only`), so even a compiler bug cannot
  write. DSL: `table`/`select`/`where` (AND)/`whereAny` (OR group)/
  `aggregate` (sum/count/avg/min/max)/`groupBy`/`having` (on aliases)/
  `orderBy`/`limit` (clamped to 100, default 20) with ops
  `eq ne gt gte lt lte contains like in isNull notNull` (`contains` escapes
  LIKE wildcards; both are ASCII-case-insensitive); joins (`category.name`, `account.name`, `batch.*`,
  `label.*`) are inferred from dotted refs to whitelisted FK edges;
  derived columns `booking_month`/`booking_year` make per-month/year
  answers expression-free. Results report `limited` + `totalMatching` when
  cut, long cells capped at 200 chars, and all failures surface as
  `{"error": …}` prompts for self-correction. The system prompt gains a
  schema/DSL reference block generated from the same catalog (only when
  the tool is advertised). lib/agent/query/*, lib/agent/tools/query-data.ts;
  ADR-0034.

## v1.16.0

### Added

- **Markdown rendering in the agent chat**: every message text — assistant
  answers (persisted and streamed), the "Denkprozess" trace, user bubbles,
  and tool chip payloads — renders through a shared markdown renderer
  ([components/agent/markdown.tsx](components/agent/markdown.tsx)). GFM
  tables/task lists/strikethrough via `remark-gfm`, typed hard line
  breaks preserved via `remark-breaks`, and fenced code blocks highlight
  when the fence declares a language (`rehype-highlight`, no
  auto-detection so streamed prose is never mis-colored) with token
  colors built on the app's own oklch palette (light and dark). Raw HTML
  renders as inert escaped text (react-markdown default, no
  `rehype-raw` — the markup never becomes a DOM element), with
  block-level HTML lines wrapped in their own paragraph so an HTML-only
  streamed frame keeps the cursor's last-child anchor; images are
  disallowed entirely (chat is text formatting, not media —
  model-generated `![](...)` never fetches a remote host), links open in
  a new tab with `noopener`, and `javascript:` URLs are neutralized by
  the default URL transform. Headings stay clamped to bubble size (no
  browser-default 2em blow-up). Single newlines render as line breaks so
  typed message formatting keeps the look it had as plain text.

## v1.15.0

### Added

- **App-wide LLM agent panel** (ADR-0033): a right-side chat dock toggled
  from the header — docked and resizable (280–720 px) on desktop, a
  full-screen overlay on mobile, with open state and width persisted in
  `localStorage`. It reuses the same llama-server as the labeler but
  through the **native OpenAI tools API**: streaming chat
  (`temperature 0.3`, reasoning-aware `reasoning_budget_tokens`) with a
  German system prompt. The tool loop runs at most
  `AGENT_MAX_TURNS` (5) rounds, ends on a tools-free final round, and
  turns tool errors into JSON results the model can react to.
- **Extensible tool registry**
  ([lib/agent/tools.ts](../lib/agent/tools.ts)): one entry per tool; the
  first is the read-only `get_category_totals` (per-period per-category
  sums, integer cents, always scoped to the **speaker's** uid — also in
  shared threads).
- **Multi-user chat threads in SQLite** (`chat_threads` /
  `chat_thread_members` / `chat_messages`: per-thread seq ordering, role
  CHECK, FK cascade) with **invite-based sharing** via the new
  `GET /api/users` directory — roles `owner | member | invited`, preview
  after join, owner rename/uninvite/delete (cascades), member leave,
  invited decline; foreign/unknown threads always 404 (no existence
  leak).
- **SSE chat endpoint** (`user` / `delta` / `reasoning` / `round` /
  `tool_call` / `tool_result` / `done` / `error` frames): the route
  persists the user message, tool rows, and assistant
  content/reasoning per event; `reasoning_content` is shown as a
  collapsible "Denkprozess" but never replayed into loop history, and
  the `error` frame distinguishes a mid-turn thread deletion from
  infrastructure failures. Keepalive ping frames cover silent LLM
  waits, and the stored chat doubles as a replayable per-round
  transcript: the history window reads the last 128 rows, fits them to
  the `LLM_CTX`-derived char budget, and anchors at the oldest user
  message inside the budget so the prompt never starts mid-tool-protocol.

### Changed

- **Layout is full-bleed by design**: composing the dock dropped the
  centered `max-w-7xl` cap — header and `<main>` render full-width, dock
  open or closed ([app/layout.tsx](../app/layout.tsx)).
- **Shared SSE plumbing extracted to
  [lib/llm/sse.ts](../lib/llm/sse.ts)** (CRLF frame separators
  preserved and regression-tested); the label path is behaviorally
  unchanged.

## v1.14.1

### Fixed

- **LLM requests no longer die at undici's fixed 300 s timeout**: the client
  now sends `stream: true` and consumes the SSE response
  ([lib/llm/client.ts](../lib/llm/client.ts)). Non-streaming requests wait
  for the entire batch to generate before the first response byte, and
  Node's fetch (undici) enforces its own 300 s `headersTimeout` /
  `bodyTimeout` that `LLM_TIMEOUT_MS` cannot extend — any batch slower
  than 300 s to first byte failed with `UND_ERR_HEADERS_TIMEOUT`. With
  streaming, llama-server flushes SSE headers immediately and emits one
  delta per token, so undici's timers reset chunk by chunk;
  `LLM_TIMEOUT_MS` (via `AbortSignal.timeout`, spanning fetch and body
  read) is the deadline while generation is active. Only `delta.content`
  accumulates (`reasoning_content` deltas are ignored, mirroring the
  non-streaming `message.content` semantics), a non-SSE response still
  parses via a fallback, and the retry taxonomy is unchanged — timeouts
  (including mid-stream aborts) are never retried. A stream that stalls
  outright instead hits undici's 300 s `bodyTimeout`
  (`UND_ERR_BODY_TIMEOUT`), which stays classified as a transient
  network error and is retried.

## v1.14.0

### Added

- **Dedicated Transaktionen tab with URL-synced filters**: the full
  transaction table moved off the Dashboard to `/transactions`
  ([ADR-0026](adr/adr-0026-server-side-table.md)); the Dashboard keeps
  analytics (KPIs + charts) only. Filter state round-trips through the
  query string (`filtersToParams`/`paramsToFilters` in
  [lib/filters.ts](../lib/filters.ts)), so filtered views are shareable
  and bookmarkable; `router.push` gives every filter state its own
  history entry. A synchronous local mirror of the URL filters plus an
  echo-key registry ([lib/url-echo.ts](../lib/url-echo.ts)) make rapid
  filter changes compose without racing async navigations, while
  external changes (back/forward, shared links) are adopted.
- **All schema fields as table columns**: Buchung, Wertstellung, Status,
  Vertragspartner, Verwendungszweck, IBAN, Typ, Konto, Kategorie,
  Label-Status, Gläubiger-ID, Mandatsreferenz, Kundenreferenz, Betrag —
  with a persisted column-visibility toggle (Spalten dropdown,
  `localStorage`). Sorting gained a Wertstellung and Status field plus
  an always-visible Sortierung dropdown chip that shows the active
  sort and direction and can sort by hidden columns.
- **Extended filter bar**: multi-select categories (checkbox dropdown),
  account filter (Alle Konten), Status (Gebucht/Nicht gebucht/Alle),
  and Label-Status (offen/gelabelt/fehlgeschlagen), shared by Dashboard
  and transactions tab.

### Changed

- **Balance/savings KPIs are scope-isolated**: `buildTimeScopedWhere`
  ([lib/analytics/engine.ts](../lib/analytics/engine.ts)) builds the
  time-scoped queries from an allowlist (user + booked rows + optional
  account + date bounds) instead of stripping content filters off the
  flow filters — new content filters can no longer leak into
  balance/savings. Flow aggregates (cashflow, categories, transaction
  count) still react to every filter including Status.

### Fixed

- **Server/client filter parsing parity**: `parseFilters` rejects
  non-positive `accountId`, matching the client.
- **Dropdown menus render in popup content** and URL filter updates
  compose correctly (echo keys are evicted by TTL so pending echoes are
  never dropped; stale keys from interrupted navigations expire).
- **Accounts fetch surfaces failures** via React Query (`res.ok` check)
  instead of silently rendering an empty list.

## v1.13.0

### Added

- **LLM reasoning on by default**: `make llm` passes `--reasoning on` and
  `--reasoning-budget` (capping the trace server-side; default 1024; only
  `on`/`off` are supported — `auto` is rejected). The app defaults to
  `LLM_REASONING=true` / `LLM_REASONING_BUDGET` (1024) and reserves
  thinking tokens in `max_tokens` — the trace shares the completion
  budget, so without the reserve the JSON truncates deterministically.
  Both sides must stay in sync on on/off: disabling thinking requires
  `make llm LLM_REASONING=off` **and** `LLM_REASONING=false` in the app
  env. All defaults are sized for the reference machine (Ryzen 5 5600X,
  32 GB RAM, RTX 3070 Ti; 27B Q4_K_M at ~3.5–4 t/s); `LLM_TIMEOUT_MS`
  rises from 300 s to 900 s so the theoretical worst-case reasoning
  request fits (timeouts are never retried). **Upgrade note:** a
  deployment that pinned the previously documented default
  `LLM_TIMEOUT_MS=300000` keeps that value — a default-batch reasoning
  request needs far more than 300 s on the reference machine and
  timeouts are never retried; raise or remove the pin.
  `LLM_REASONING=true` with `LLM_REASONING_BUDGET=0` is rejected at
  startup (Makefile and app config) — budget `0` is llama-server's
  end-thinking-immediately (use `LLM_REASONING=false`), and as a
  client-side reserve `0` would let the trace eat into the label JSON.
  Uncapped thinking (`-1`) is not supported either: the client cannot
  reserve `max_tokens` for an unbounded trace.
- **Budget sync is enforced per request**: the client pins
  llama-server's thinking cap (llama.cpp's `reasoning_budget_tokens`
  request field, which overrides the `--reasoning-budget` flag) to its
  own `LLM_REASONING_BUDGET` on every reasoning-enabled request — the
  trace can no longer outgrow the reserve, no matter what flags an
  already-running server or Docker container was started with. The
  server's `--reasoning-budget` becomes a fallback cap for non-app
  traffic; `make llm` now also notes a budget mismatch against the app
  env (`.env`) the same way it does for on/off.
- **Both reasoning spellings accepted everywhere**: `LLM_REASONING`
  accepts `true`/`false` and `on`/`off` on both sides (app config and
  Makefile, normalized onto the boolean / llama-server's `on`/`off`
  respectively), so an exported `LLM_REASONING=on` no longer pauses the
  label worker with a config error while the server starts fine.

## v1.12.0

### Changed

- **Favicon matches the Geldlage brand**: `app/icon.svg` now uses the
  neutral-gray + emerald-green theme palette (the chart greens on a neutral
  gray tile, `#333333`) instead of the pre-rebrand slate/sky-blue colors. The
  same mark appears in the header wordmark and the mobile nav sheet
  (`components/logo.tsx`).

## v1.11.0

### Changed

- **Rebranded to Geldlage** (formerly DKB Analytics): the tool is becoming
  bank-agnostic with many data sources and ML/LLM functionality at its core,
  so the bank-specific name no longer fits. Product surfaces (UI, docs,
  Docker image `ghcr.io/j-stechmann/geldlage`, OIDC client id, compose
  project, GHCR path) and internal identifiers (cookie names, `globalThis`
  singleton keys, default DB path `./data/geldlage.db`) are renamed; the
  DKB CSV import stays fully compatible.
  - **Database file adoption**: the default DB file used to be
    `./data/dkb.db`. On first boot after the upgrade, an existing `dkb.db`
    (with its WAL sidecars) in the database directory is renamed to the
    configured `DATABASE_PATH` (`./data/geldlage.db` by default, Docker:
    `/app/data/geldlage.db`) so the upgrade keeps all data with no manual
    step. An existing target file is never overwritten; deployments that
    set `DATABASE_PATH` explicitly and already have a DB there are
    unaffected. Pre-rebrand data lives on in `dkb.db` only when a target
    file already exists.
  - **User identity migration**: users are keyed on `(issuer, subject)` and
    the rebrand changed the default dev issuer URL
    (`…/application/o/dkb-analytics/` → `…/application/o/geldlage/`), so a
    pre-rebrand login would JIT-provision a fresh empty workspace while the
    data stayed owned by the old issuer. When `LEGACY_OIDC_ISSUER_URL` is
    set (dev `.env` ships the value) and every user in the DB matches that
    legacy issuer, `users.issuer` is rewritten to the configured
    `OIDC_ISSUER_URL` once at startup; a same-subject duplicate created
    under the new issuer in the meantime is merged into the pre-rebrand
    user. Deployments with a third, unrelated issuer are skipped (loud
    warning) so a live multi-provider setup is never re-pointed.
  - **Sessions are invalidated by the upgrade**: the session cookie was
    renamed (`dkb_session` → `geldlage_session`) and the session JWT's
    audience changed (`dkb-csv-export-analysis` → `geldlage`), so all
    pre-rebrand cookies fail verification and every user simply logs in
    again — no stale-cookie handling was added, none is needed.
  - **Dev OIDC stack migration (automatic)**: the compose project rename
    (`dkb-analytics-dev-oidc` → `geldlage-dev-oidc`) would let a
    still-running pre-rebrand stack keep holding port 8081, making `make
oidc` silently provision into the old project's Authentik. `make oidc`
    now tears the old project down automatically before starting the
    renamed stack (no-op when absent); the orphaned
    `dkb-analytics-dev-oidc_authentik-db` volume is left in place —
    `docker volume rm dkb-analytics-dev-oidc_authentik-db` removes it.

## v1.10.1

### Security

- **Client-settable `X-Forwarded-*` headers are only trusted with
  `APP_ORIGIN` set**: those headers are not fetch-forbidden, so on a
  directly-exposed app (no proxy stripping them) an attacker page could set
  them via `fetch()` and pass trust checks built on them. Two places
  aligned on the same rule — `APP_ORIGIN` is the operator's declaration
  that a proxy fronts the app and normalizes those headers; the plain
  `Host` header and the request's own protocol stay trusted in all cases:
  - The CSRF guard (`assertSameOrigin`) no longer honors
    `X-Forwarded-Host`/`X-Forwarded-Proto` without `APP_ORIGIN` — an
    attacker page could otherwise mirror its `Origin` to a forged
    `X-Forwarded-Host` and pass the origin check with the session cookie
    attached on browsers without Fetch Metadata (`Sec-Fetch-Site` absent,
    e.g. Safari < 16.4; SameSite=Lax does not close this — Lax cookies ride
    same-site requests).
  - `sessionCookieOptions` no longer reads `X-Forwarded-Proto` without
    `APP_ORIGIN` — a forged `https` value could otherwise flip the
    `Secure` attribute as a cookie-overwrite gadget (an attacker-set
    `http`/absent value could also strip it; both directions now require
    the proxy declaration).
  - Corrected the guard's `Origin: null` rationale (residual risk: same-site
    attacker content on a browser without Fetch Metadata — where Lax does
    not hold the line).

### Fixed

- **Logout (and every mutating request) rejected with 403
  `cross_site_request_rejected` when browsing via a LAN IP or hostname**:
  the CSRF guard (`assertSameOrigin`) built its allowed-origin set from
  `APP_ORIGIN` and `request.url` — but the Next dev server normalizes
  `request.url` to the server's initialized hostname (`localhost`), so
  requests arriving via any other Host carried an Origin that could never
  match. The guard now also accepts the origin derived from
  `X-Forwarded-Host`/`Host` (+ `X-Forwarded-Proto`) as browser-facing
  origin, and compares hosts case-insensitively (`URL.origin` lowercases
  the Host-derived host while browsers echo `Origin` in the case used to
  reach the server — `http://Desktop:x` vs `http://desktop:x` used to
  fail). Unparseable `Origin` headers fail closed. Attacker pages still
  can't pass (their `Origin` never equals the app's `Host`), and
  cross-site `Sec-Fetch-Site` stays blocked.
- **Chromium's post-OIDC `Origin: null` form POSTs**: after the OIDC login
  round-trip, Chromium (observed in 153) can send a form POST from the
  app's own page with the literal `Origin: null` alongside
  `Sec-Fetch-Site: same-origin` — the navigation initiator is treated as
  opaque even though the document origin is the app's. The guard now
  accepts `Origin: null` **only** when `Sec-Fetch-Site` is `same-origin`
  or absent (both browser-generated and unspoofable); `Origin: null` with
  cross-site/same-site fetch metadata (sandboxed attacker iframes) stays
  rejected. Reproduced end-to-end with real Chromium (login → Abmelden →
  post-logout redirect) before and after the fix.

### Changed

- **`make dev` cleans up after itself**: on exit (Ctrl-C included) it now
  tears down the dev OIDC provider containers it started
  (`docker compose down` — the `authentik-db` named volume keeps the
  provisioned client, so the next start re-creates containers from the
  _current_ `compose.dev.env` instead of serving stale volume state).
  Pre-existing llama-server or OIDC stacks are left alone (marker files
  track what the invocation started), so parallel sessions don't steal each
  other's services. `make stop` removes the OIDC containers too;
  `oidc-stop` is now an alias of the new `oidc-down` (`compose stop` →
  `compose down`, volume kept).
- **`make dev`'s exit trap no longer tears down services it didn't start**:
  the trap's llama-server branch called `make stop`, whose new `oidc-down`
  step also removed a _pre-existing_ OIDC stack — contradicting the
  "left running after exit" message. The trap now uses the new pidfile-only
  `llm-kill` target (no OIDC coupling, no failing health check), so a
  pre-existing stack is always left running. `make stop` keeps its
  interactive both-services teardown (explicit intent), but a failed
  llama-server health check now only reports leftovers instead of aborting
  before `oidc-down` runs.
- **Stale marker files can no longer hijack the next `make dev`**: when a
  previous run died without its trap (SIGKILL, power loss),
  `/tmp/llama-server.managed` / `/tmp/geldlage-oidc.managed` lingered and the
  next run would tear down services it didn't start. `make dev` (and
  `make llm`) now clear a marker whenever the service it references is
  healthy at startup, so markers only ever describe _this_ run's services.
- **`make llm-stop` no longer stops the dev OIDC provider**: it was an
  alias of `stop`, which gained the `oidc-down` step — restarting only the
  LLM side unexpectedly tore down the IdP mid-session. `llm-stop` is now a
  llama-server-only teardown (`llm-kill` + leftover report); full teardown
  remains `make stop`.

## v1.10.0

### Breaking

- **Multi-user migration starts fresh**: tables pre-dating the users table
  (accounts, import batches, transactions, categories, label rules) are
  dropped and recreated user-shaped on startup — pre-multi-user rows cannot
  be attributed to an owner, so all existing data is discarded. The
  migration is idempotent across hot reloads (ADR-0005). See
  `docs/adr/adr-0032-multi-user-oidc.md`.

### Added

- **Mandatory OIDC login with per-user data isolation** (supersedes the
  no-auth posture of ADR-0031): generic OIDC provider via issuer discovery
  (`openid-client`) with PKCE + state + nonce, a `jose`-signed HS256 session
  cookie, auth routes under `/auth/*`, and a `proxy.ts` gate (Next 16
  middleware convention) that redirects pages to `/auth/login` and returns
  401 JSON for `/api/*` (the health endpoint stays open for the Docker
  healthcheck). Users are JIT-provisioned on first login keyed on
  (issuer, subject); no allowlist.
- **Per-user isolation**: `user_id` stamped on accounts, import batches,
  transactions (denormalized), categories and label rules. All 17 route
  handlers, the import pipeline, the label worker and analytics are
  user-scoped; account uniqueness moved to (user_id, iban) so the same IBAN
  can exist per user; learned rules and prompt label vocabulary are per
  owner. UI: header user chip + logout, `/api/me` whoami, and an `apiFetch`
  wrapper that redirects to `/auth/login` on 401.
- **Dockerized dev OIDC provider**: throwaway Authentik stack
  (`make oidc`, compose.dev.yaml) auto-started by `make dev` / `make app`,
  provisioned idempotently via API; config survives restarts in a named
  volume. New targets `oidc-stop`, `oidc-status`, `oidc-logs`.
- **Mobile navigation**: hamburger nav sheet replacing the overflow header;
  the LLM badge shows the full label only from the `md` breakpoint.

### Security

Security-audit follow-ups (threat model: a guest on the same network):

- **CSRF guard on every mutating route**: all non-GET API handlers and the
  auth endpoints now share `assertSameOrigin` (lib/auth/guard.ts) —
  `Origin`/`Sec-Fetch-Site` must match the app origin or the request gets
  `403 {"error":"cross_site_request_rejected"}`. Closes the same-site
  cross-origin gap that `SameSite=Lax` alone leaves open. `/auth/logout` was
  refactored onto the same helper (error code renamed from
  `cross_site_logout_rejected`). Note this is fail-closed: a reverse-proxied
  deployment without `APP_ORIGIN` now gets 403 on every mutating call (the
  internal origin can never match the browser's public Origin) — previously
  only `/auth/logout` rejected such requests; set `APP_ORIGIN` when proxying.
- **Plaintext-HTTP warning at startup**: when `APP_ORIGIN` is set and not
  HTTPS the boot logs a loud warning — bank data over plain HTTP is readable
  and script-injectable by anyone on the network. Docs now state TLS is
  mandatory for any non-localhost deployment.
- **Security headers**: `Content-Security-Policy` (no cross-origin scripts,
  `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy` on all routes;
  `Cache-Control: no-store` on `/api/*` and `/auth/*`.
- **Constant-time OIDC state comparison** (`node:crypto.timingSafeEqual`) in
  `/auth/callback` instead of `===`.
- **Cookie readers hardened**: malformed percent-encoded cookie values now
  resolve to null (401/redirect) instead of throwing a 500
  (`getSession`, `cookieValue`).
- **Dev IdP hardening**: compose.dev.yaml binds Authentik to `127.0.0.1`
  only and reads credentials from the gitignored `compose.dev.env`
  (template: `compose.dev.env.example`, created on first `make oidc`) —
  previously the bootstrap password/token were committed in the compose
  file and the admin UI listened on all interfaces.
- Startup reminder to keep `data/` and `.env` owner-only on multi-user
  hosts (umask 077 / chmod 600).

## v1.9.1

### Fixed

- `GET /api/labels` reported wrong `ruleCount` values (usually 0): the
  correlated subquery's unqualified `"id"` resolved to the inner
  `label_rules.id` instead of the outer `categories.id` (SQLite column
  shadowing). The reference is now table-qualified, and a regression test
  seeds two rules to catch any future masking.

## v1.9.0

### Changed

- Git-flow is now in place: `develop` is the integration branch for all work
  (features, fixes, Dependabot PRs); `master` holds only released code.
  See `CONTRIBUTING.md`.

### Added

- Categories now have **permanent, unique** colors, stored in a new
  `categories.color` column (unique index). Colors are allocated at creation
  (curated 12-color oklch palette first, then procedural unique colors) and
  backfilled deterministically for existing DBs on startup. The chart, table
  badges, filter dots, and label lists all render the stored color; the old
  id-hash remains only as a legacy fallback.

## v1.8.0

### Breaking

- Label rules are now keyed on the strict triple (payer, payee, counterparty IBAN) instead of (IBAN, name key). The `label_rules` table is rebuilt on startup, which **discards all previously learned rules**. Rules regenerate automatically as labels are re-assigned; there is no other visible signal of the loss.

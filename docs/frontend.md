# Frontend

Every page is a **client component**: the entire UI is a live dashboard
driven by filters, polling, and toasts, with no server-rendered data
([ADR-0023](adr/adr-0023-client-components-react-query.md)). The only Server
Components are `app/layout.tsx` (static shell hosting client islands: nav,
LLM health badge, theme toggle) and the legacy `app/planung/page.tsx`
redirect to `/plans`. This Next.js version has breaking changes
vs. common knowledge — the vendored docs under
`node_modules/next/dist/docs/` are the authoritative reference (see
`AGENTS.md`).

## Stack

| Piece      | Choice                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Framework  | Next.js 16.3.3, React 19 ([ADR-0001](adr/adr-0001-bun-toolchain.md))                                                           |
| Styling    | Tailwind v4 (CSS-first, no config file), oklch palette, `font-serif` body                                                      |
| Components | shadcn/ui "base-nova" style on **`@base-ui/react`** — not Radix ([ADR-0024](adr/adr-0024-ui-stack-tailwind-shadcn-base-ui.md)) |
| Data       | React Query 5 ([ADR-0023](adr/adr-0023-client-components-react-query.md))                                                      |
| Charts     | Recharts 3 in shadcn `ChartContainer`, custom zoom hook                                                                        |
| Toasts     | sonner, one toast per HTTP outcome, German copy                                                                                |
| Icons      | lucide-react                                                                                                                   |
| Theming    | next-themes (class attribute, system default)                                                                                  |

Provider nesting (`components/providers.tsx`): ThemeProvider →
QueryClientProvider → TooltipProvider → ActiveImportProvider →
DragDropProvider → children + AppOverlays (ImportProgressPill + Toaster,
repositioned under the mobile agent dock). The agent panel
([ADR-0033](adr/adr-0033-agent-panel-tool-loop.md)) deliberately adds **no
provider**: its open/width state lives in a module-level
`useSyncExternalStore` store (see below).

## Agent panel

The app-wide "KI-Chat" ([ADR-0033](adr/adr-0033-agent-panel-tool-loop.md),
all in [components/agent/](../components/agent/)): an LLM chat panel with
native tool access to the user's own finance data, composed into
`app/layout.tsx` — `AgentToggle` sits in the header's right group
(before `LabellerHealthBadge`), and `AgentDock` is rendered as a flex sibling
next to `<main>` in the main content row, so pages and `AppNav` keep
their own markup. Composing the dock dropped the centered `max-w-7xl`
cap — the header row and `<main>` render full-bleed (`max-w-full`).
`<main>` additionally carries `min-w-0` (overrides the flex-item default
`min-width: auto`, which otherwise refuses to shrink below the content's
intrinsic width and overflows the page with a horizontal scrollbar once
the dock takes its space) and `@container` (the query container the page
grids key off — see below; its layout containment makes `<main>` the
containing block for `position: fixed` descendants, so fixed overlays must
be portaled or live outside main).

| Component / module                      | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components/agent/agent-toggle.tsx`     | Header icon button (`aria-pressed`), toggles the dock via the shared panel store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `components/agent/agent-dock.tsx`       | Dock frame: resizable right column on md+ (`ResizeHandle` with pointer capture), full-screen overlay with close button below md                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `components/agent/agent-chat.tsx`       | Slim orchestrator (~200 lines): composes the four UI parts around the two hooks; owns the mutation handlers with their German toasts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `components/agent/thread-bar.tsx`       | Thread bar: new-chat, inline rename, owner actions (rename/invite/delete), member leave, grouped dropdown (Meine Chats / Geteilte Chats / Einladungen, `ThreadSelect`/`ThreadGroup`)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `components/agent/message-list.tsx`     | Message list: persisted rows (`MessageRow`, `UserBubble`) in threadSeq order — per-round assistant rows interleave with their tool chips (chips-only rounds render no bubble), optimistic pending user message (retired once the authoritative view contains the `user`-frame-echoed row id), streaming view (frozen per-round bubbles + live bubble), pin-to-bottom, invited join panel + empty state; user bubbles render through the shared markdown renderer                                                                                                                                                                                |
| `components/agent/markdown.tsx`         | The ONE markdown renderer for all chat text (assistant content, Denkprozess, user bubbles, tool chip payloads): GFM + typed line breaks + `rehype-highlight` (`detect: false`) on `foreground`-opacity tokens so it works on both bubble variants; headings clamped to bubble size (no browser-default 2em), raw HTML renders as inert escaped text (block-level HTML lines get a root-level paragraph wrap, which also anchors the streaming cursor on HTML-only streamed frames), images disallowed (chat is text, no remote fetches), links `noopener`, streaming cursor injected via `::after` (STREAMING_CURSOR in `assistant-bubble.tsx`) |
| `components/agent/assistant-bubble.tsx` | The ONE assistant bubble: reasoning toggle ("Denkprozess"), tool chips, streamed/persisted markdown content — `streaming` only toggles defaults (thinking open, cursor)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `components/agent/tool-chip.tsx`        | Tool round chip (name + expandable JSON args/result rendered through the markdown renderer: JSON payloads pretty-printed as a fenced `json` block, non-JSON fallback raw text stays a language-less fence), shared by persisted rows and the streaming bubble                                                                                                                                                                                                                                                                                                                                                                                   |
| `components/agent/chat-input.tsx`       | Composer: auto-growing textarea (max-height then scroll, re-measured when the dock/window reflows it), Enter sends, Shift+Enter inserts a newline (IME composition excluded), send button swaps to stop while streaming                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `components/agent/invite-dialog.tsx`    | Member-management dialog (owner): roster from `GET /invites` fetched only while open (owner row with "Besitzer" badge, joined "Mitglied", invited "Eingeladen") with per-row retract/remove for non-owners (disabled while that row's removal is in flight), plus the invite section — user directory fetched only while open minus the roster, checkbox multi-select                                                                                                                                                                                                                                                                           |
| `components/agent/use-agent-threads.ts` | Threads/detail React Query hooks (polling 15 s / 4 s paused while streaming), active-thread derivation with `localStorage` persistence (`geldlage.agent.thread`), lazy thread creation                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `components/agent/use-agent-turn.ts`    | Streaming turn state machine: optimistic user message (aligned via the `user` frame's persisted row id), SSE consumption into per-round segments — each `round` frame freezes the current prose/reasoning bubble and tool chips attach to the round that called them (mirroring the server's per-round persistence) —, abort handling (Stop button and unmount both abort), post-done invalidation of messages+threads (before dropping the optimistic state, so rows and bubbles swap in one commit)                                                                                                                                           |
| `components/agent/agent-api.ts`         | Typed fetchers for all agent endpoints, React Query keys (`THREADS_KEY`/`MESSAGES_KEY`/`MEMBERS_KEY`/`USERS_KEY`), `ApiError` on non-OK JSON (a 404 for invited preview surfaces as a query error, not fake data)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `components/agent/sse-events.ts`        | Client-side dispatch of the named SSE frames (incl. the bare `round` segment boundary), built on the SHARED parser `lib/llm/sse.ts` (`sseGenerator`) — the same generator the server-side loop client consumes                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `components/agent/types.ts`             | Client-side DTOs mirroring the server contract (single source, no inline copies)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `components/agent/panel-state.ts`       | Module-level `useSyncExternalStore` store: `{open, width}`, persisted to `localStorage` (`geldlage.agent.open`/`.width`); SSR serves closed, lazy first-client hydrate (no provider, no layout flash)                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**Dock behavior**: on md+ the panel is a sticky flex column pinned under the
header (`top-14`, `h-[calc(100svh-3.5rem)]`) whose width the user drags
between 280 and 720 px (clamped, persisted) — additionally capped at
`100vw − 320px` (CSS `max-w-[calc(100vw-320px)]` re-clamps on every window
resize without a listener; the same cap applies to drag/keyboard resize) so
the page keeps at least 320px beside the dock — roughly: `100vw`/innerWidth
include the vertical scrollbar, so the space beside the dock falls the
scrollbar's width short of the full 320px when the cap is active. Window
resizes never touch the persisted width (it restores when the window grows
again); drag/keyboard resize clamp to and _commit_ the cap instead. Below md
it renders as a fixed full-screen overlay. Page content is
**container-responsive**, not
viewport-responsive: `<main>` is a Tailwind `@container`, and its grids use
`@min-[640px]:` / `@min-[1024px]:` variants (same intent as the old `sm:` /
`lg:` viewport breakpoints — but container queries measure main's content
box, so they fire ~2rem (px-4) later) so layouts reflow against the width
actually left of the dock instead of crushing beside it. The chat is
streamed over SSE
(`delta`/`reasoning`/`tool_call`/`tool_result`/`done`/`error` frames):
content renders incrementally into a streaming bubble, the model's thinking
trace appears as a collapsible **Denkprozess** (open while streaming,
collapsed on the persisted row), and each tool round renders as a **tool
chip** (name + expandable JSON args/result). All message text — answers,
Denkprozess, user bubbles, chip payloads — renders as **markdown**
(`markdown.tsx`; fenced code highlights on an explicit language,
typed line breaks preserved, raw HTML escapes to inert text).

**Threads and invites**: the thread bar dropdown groups Meine Chats /
Geteilte Chats / Einladungen; selecting an invite shows the join panel
(Annehmen/Ablehnen) instead of messages — content unlocks exactly on join
(the API 404s for invited users, and `agent-api.ts` turns that 404 into a
query error so the join panel renders). Owners get rename, member
management (the `InviteDialog` shows the roster from
`GET /api/agent/threads/[id]/invites` — retract pending invites, remove
joined members — and invites from the user directory via `GET /api/users`,
filtering out roster members) and delete; joined members get leave;
invited users decline. Sending the first message can auto-create a
thread; the active thread id persists in `localStorage`.

**React Query keys** (same conventions as above):

| Query key                      | Fetches                            | Polling                                          |
| ------------------------------ | ---------------------------------- | ------------------------------------------------ |
| `["agent-threads"]`            | `/api/agent/threads`               | 15 s                                             |
| `["agent-messages", threadId]` | `/api/agent/threads/[id]/messages` | 4 s, **paused while streaming** (`retry: false`) |
| `["agent-members", threadId]`  | `/api/agent/threads/[id]/invites`  | — (only while the member dialog is open)         |
| `["agent-users"]`              | `/api/users`                       | — (only while the member dialog is open)         |

After a turn finishes (`done` or abort), the messages query is invalidated
and replaced by the persisted rows.

## React Query conventions

Global defaults: `staleTime: 5_000`, `refetchOnWindowFocus: false` —
deliberately conservative; only a few things poll:

| Query key                            | Fetches                     | Polling                                                                                              |
| ------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `["analytics", params]`              | `/api/analytics?…`          | — (invalidation-driven)                                                                              |
| `["transactions", params]`           | `/api/transactions?…`       | —                                                                                                    |
| `["labels"]`, `["categories"]`       | label/category lists        | —                                                                                                    |
| `["accounts"]`                       | account list (FilterBar)    | —                                                                                                    |
| `["label-rules", labelId]`           | rules per label             | —                                                                                                    |
| `["label-rules", ruleId, "matches"]` | rule match preview          | live: refetched by invalidation while the dialog is open                                             |
| `["imports"]`                        | import history              | 5 s                                                                                                  |
| `["import-current"]`                 | active + recent outcomes    | once on full page load                                                                               |
| `["import", batchId]`                | active batch status         | **1 s, only while non-terminal** (backs off exponentially to 30 s after consecutive fetch failures)  |
| `["llm-health"]`                     | LLM reachability            | 30 s                                                                                                 |
| `["plans"]` / `["plans", params]`    | full list / paged plan list | —                                                                                                    |
| `["plan-occurrences", params]`       | expanded occurrences        | — (fetched per visible calendar range)                                                               |
| `["prediction", accountId ?? "all"]` | two-month daily forecast    | 2 s while `pending` (capped at 60 pending updates); at `retryAt` during backoff; no placeholder data |

- **Two-phase keys**: filter/page/sort state serializes into the key
  (`["transactions", params.toString()]`), so every combination gets its own
  cache entry and back/forward between filter states hits cache.
- **`placeholderData: prev => prev`** on table and analytics queries keeps
  content visible (dimmed) during refetches instead of flickering to
  skeletons.
- **Invalidation fan-out**: the labels page has a shared `invalidateAll()`
  hitting `labels`, `label-rules`, `transactions`, `analytics`, `categories`
  after any label/rule mutation; import completion invalidates
  `analytics`/`transactions`/`categories`/`labels`/`prediction`/`imports`
  (the last one refreshes the history row and its restore control immediately);
  label mutations and plan mutations also invalidate `prediction`; retry invalidates
  `imports`/`import`/`transactions`/`analytics`/`categories`. Mutations are
  plain `fetch` calls in event handlers (no `useMutation`), each branch with
  its own toast.
- **Value-based filter reset**: the table resets `page` to 1 when filters
  change without an effect — `filterKey` (memoized `filtersToParams
(filters).toString()`) is compared against `lastFilterKey` state during
  render, and a difference triggers `setPage(1)`. Page changes alone don't
  re-fire it.

## Pages

### `/` — Dashboard

FilterBar (debounced text, date range, type, multi-select categories, account,
Status, Label-Status) → KPI row → three charts. No transactions table — it
lives on its own tab. Flow aggregates (cashflow, categories, transaction
count) react to every filter including Status; balance is
time-scoped by design: snapshots anchor an absolute booked account balance,
so content filters (q/type/category/labelStatus/**status**) are ignored
([lib/analytics/balance.ts](../lib/analytics/balance.ts),
`buildTimeScopedWhere`).

### `/transactions`

The full transaction table: **all schema fields as columns** (Buchung,
Wertstellung, Status, Vertragspartner, Verwendungszweck, IBAN, Typ, Konto,
Kategorie, Label-Status, Gläubiger-ID, Mandatsreferenz, Kundenreferenz,
Betrag) with a persisted column-visibility toggle (Spalten dropdown).
Hand-rolled on shadcn `Table` primitives with server-side everything:
pagination (fixed 25 rows), sorting (booking date, value date, status,
payee, amount), and filtering all happen in SQL; the client only
serializes state into the query string
([ADR-0026](adr/adr-0026-server-side-table.md)).

**Expandable detail row**: every row gets a narrow chevron column; clicking
the row (or the focusable chevron button) expands an inset panel below it
with the row's values as a definition list — full Vertragspartner and
Verwendungszweck (`whitespace-pre-wrap`, so structured multi-line SEPA
purposes read exactly as intended), IBAN, Gläubiger-ID and
Mandats-/Kundenreferenz (hidden when empty), plus Typ/Konto/Kategorie.
Accordion semantics (one expanded row at a time); the expansion resets on
page/sort/filter change (same value-based reset pattern as `page`). Rows
are deliberately **not** focusable — keyboard users toggle via the chevron
button (`Enter`/`Space`, `aria-expanded` + `aria-controls`). Row activation
is disambiguated from text-selection drags and double-clicks by
[hooks/use-row-activation.ts](../hooks/use-row-activation.ts) (one hook
instance feeds every row); the `Kategorie zuweisen` button stops
propagation so it never toggles the row.

**Deep-link focus** (`?tx=<id>`): bank chips on the /calendar page link
here with only the row id in the URL. The table then switches its query to
the id lookup (`GET /api/transactions?id=<id>` — `queryTransactionById`,
user-scoped, ignores every other filter/pagination state, a miss is an
empty page, never a leak) and shows exactly that row — expanded,
highlighted (`data-focus` outline) and scrolled to on first sight
(render-time state adjustment with the value-based reset preserved; the
mount count fires too). The state's dead controls stay visibly off: the
sort dropdown, the pager (reading "Fokus" instead of a stale "N / 1") and
the column-header sort buttons — a header click would only mutate the sort
that resumes after leaving focus mode. Any filter edit drops the `tx`
param and returns the table to normal browsing. Regression-tested in
[tests/transactions-table-focus.test.tsx](../tests/transactions-table-focus.test.tsx)
(asserts the id query itself is what fetched the row).

**Column visibility store**
([components/table-columns.ts](../components/table-columns.ts)): a
module-level `useSyncExternalStore` store like
[components/agent/panel-state.ts](../components/agent/panel-state.ts) — SSR
and the hydration render deliver `DEFAULT_VISIBLE` (fixed server snapshot)
while the browser picks up the persisted config right after hydration (no
hydration mismatch, no `setState` in effect); cross-tab `storage` events
are picked up, and when a write throws (Safari private mode, quota) an
in-memory override keeps the toggle working for the session. The table
files split by concern: `components/transactions-table.tsx` is the slim
orchestrator (state, query, toolbar, pagination),
`components/transaction-row.tsx` renders the row pair (main row + detail
row, with `TxRow` an alias of the shared `TransactionRow` contract),
`components/assign-label-dialog.tsx` is the category dialog.

**URL-synced filters**: filter state round-trips through the query string
(`filtersToParams`/`paramsToFilters` in
[lib/filters.ts](../lib/filters.ts)), so filtered views are shareable and
bookmarkable. Date params are validated on parse with the same
`isValidIsoDate` predicate the list routes use, so a shape-valid but
impossible date in a hand-edited or shared URL is ignored instead of being
sent to an API that answers `400 invalid_date`. The page keeps a synchronous
local mirror of the URL filters so
rapid changes compose instead of racing async `router.push` commits; own
URL updates are recognized via echo keys (timestamps of the query strings we
produced) and must not clobber newer local state — external navigations
(back/forward, shared links) are adopted. The page is wrapped in Suspense
per the Next 16 `useSearchParams` conventions. Category cells are badges
colored by the golden-ratio oklch palette; pending rows show a dashed "wird
kategorisiert" badge, failed/unlabeled rows "ohne Kategorie".

**Label assignment** (`AssignLabelDialog`): clicking a category cell opens a
searchable label list — single click selects, **double-click assigns
instantly**; a "…neu erstellen und zuweisen" action POSTs `{labelName}` (the
server creates the category and learns a rule in the same request).

**Sortierung dropdown**: sorting lives in an always-visible dropdown whose
button chip shows the active sort and direction; it also lets you sort by a
column that is currently hidden (sort headers render only on visible
columns). Column header clicks toggle desc/asc, switching columns starts
descending. Hiding the active sort column keeps the sort active — the chip
makes it discoverable.

### `/imports`

Dropzone (file picker + per-page drop), the active import card (stage,
two progress bars: rows `(imported+duplicate+updated)/total` and labels
`(done+failed)/total`), and history with a retry-labeling button for
exhausted rows. Retrying re-points owning completed or failed batches to
`labeling` (same as label deletion/rule apply; a failed batch's stale error is
cleared), so an already-observed pill resumes and the batch completes again
instead of leaving a stale terminal summary behind. A batch this tab never
mounted has no per-batch query to invalidate; its history row offers
"Fortschritt anzeigen".

**Drag-and-drop** works globally: `components/drag-drop-provider.tsx` listens
on window-level `dragenter/dragover/dragleave/drop` with a drag counter (to
survive child enter/leave noise) and shows a full-screen "CSV hier ablegen"
overlay; drops validate the `.csv` extension and POST the file as
`FormData`, then the shared `ActiveImportProvider` polls the new batch at
1 Hz until `completed`/`failed` and fires the invalidation fan-out + toast.

### `/labels`

Label CRUD (create form, rename dialog — which flips `origin` to `manual` —
and a delete dialog that spells out the consequences: transactions lose their
category and get re-labeled by the LLM, learned rules are removed). Each
label lists its learned rules with edit/delete plus the **apply dialog**,
whose match count is the live `["label-rules", ruleId, "matches"]` query so
the preview tracks concurrent changes while open. Rule dialogs are derived
from the live rules list (`rules.find(...)`), so a concurrently deleted rule
auto-closes its dialog instead of operating on stale state. Rules are only
created implicitly — by assigning labels in the transactions table.

### `/plans` — Planung

The plan CRUD list (calendar and plan list were split out of the old
combined `/planung` board; `/planung` now redirects here). Geplante
Transaktionen ([ADR-0035](adr/adr-0035-planned-transactions-rrule.md), guide
[planning.md](planning.md)) — all UI in
[components/planning/](../components/planning/):

| Component                                    | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `components/planning/api.ts`                 | DTOs, typed fetchers, React Query keys + hooks (`usePlans`, `usePlansPage`, `usePlanOccurrences`), mutation helpers, `describeRrule` (German RRULE summary)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `components/prediction/api.ts`               | `usePrediction(accountId)` React Query hook for `GET /api/predictions/forecast`; the two-phase key is `["prediction", accountId ?? "all"]` and never serves cross-account placeholder data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `components/planning/plans-list.tsx`         | Server-paged plan table: debounced search over counterparty/purpose/notes/account/category, status filter (Alle Status/Aktiv/Pausiert/Beendet), 20 rows per page in a scrollable sticky-header table, row actions (edit, pause/activate/finish, delete with confirm) and the shared create/edit dialog. The `count(*)` runs in the same request without the row projection, so `nextDueDate` is expanded only for the rows on screen                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `components/planning/plan-calendar-view.tsx` | `/calendar` wrapper: `PlanCalendar` plus the shared plan dialog for planned chips (looked up in `usePlans`) and a "Plan anlegen" action; the plan-list read failure surfaces a retryable ErrorState but does not take the calendar down. The chip lookup requests `includeNextDue=0`, so the full list arrives without the per-plan next-date walk                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `components/planning/plan-calendar.tsx`      | `<EventCalendar>` composition: views `month` (default)/`agenda`, drags/resizes off (plans are edited via dialog, never dragged); THREE chip families — planned occurrences (full category color — muted when paused/matched, destructive when überfällig), real booked transactions (washed toward muted via `color-mix`, `•`-prefixed) and pending `Nicht gebucht` rows (washed further, hollow `◌` + dashed provisional outline via the chip's `chipVariant` local extension, mirroring the transactions table's pending language) — planned + bank chips fetched per visible range; `onRangeChange` feeds both queries; de locale + German i18n overrides. Click semantics: a PLAN chip opens its edit dialog; a BANK chip deep-links to `/transactions?tx=<id>` — the table queries the single row by id and expands, highlights and scrolls to it (see below) |
| `components/planning/plan-dialog.tsx`        | Create/edit: amount (German text → cents via `parseGermanAmountToCents`), direction, counterparty/purpose/notes, account + category selects, and the **RRULE builder** — frequency (Einmalig/Täglich/Wöchentlich/Monatlich/Jährlich), interval, weekday chips, monthly day-list vs. weekday-ordinal (BYDAY=1FR = "1. Fr"), yearly month chips + pattern, end condition (Nie/Am Datum — noon-anchored, so the final day stays included/Nach N). A raw RRULE input is always visible (auto-synced from the builder; direct edits take over and validate exactly like the server via `validateRrule` — an invalid raw rule disarms save inline, and the Wiederholung select tracks the raw text's FREQ so clearing it reads as "Einmalig"), the live "Vorschau" shows the next ≤ 3 dates — computed by the SAME `rrule` engine as the server                          |

**Search & paging** are server-side (`GET /api/plans?q&status&page&pageSize`,
page size capped at 100): the list only serializes its state into the query
string, resets to page 1 on a filter change or a successful create (clearing
the active search/status so the new plan is visible), and follows the server's
`pageCount` when a delete (or a status change) empties the last page. A failed
background refetch keeps the cached rows readable but surfaces the retryable
ErrorState rather than reading as success, and the row actions stay disarmed
while that banner is up so a stale row cannot be mutated. The same guard
covers the previous query's placeholder rows while a page/filter transition
is still loading (row actions and "Weiter" are disabled, "Zurück" stays open so
a stalled transition is escapable, and the count/pager figures show "…" until
the new key answers), so an action can never target a row or page that belongs
to the query being replaced. Search is
case-insensitive across non-ASCII text too (the shared `search_fold` SQL
function — SQLite's `LIKE` folds ASCII only), and its metacharacters (`%`/`_`)
are literal, not wildcards. Calls without paging
params still receive the full list — the calendar's plan lookup and the
read-time match reverse lookup depend on that contract; those lookups add
`includeNextDue=0` since they never read `nextDueDate`, which keeps the
per-plan next-date walk confined to the `/plans` page rows (plus the agent's
unpaged `list_plans`).

### `/calendar` — Kalender

The calendar half of the former `/planung` board, full-width. Same
occurrence semantics as above; the legend (planned/banked/pending/overdue)
lives in the page header, and "Plan anlegen" opens the shared plan dialog in
create mode. Window reads are per visible range; a failed read keeps the
retryable banner, while a window beyond ±60 months of today shows the
navigation hint instead of a dead retry. A failed plan-list read keeps the
calendar and "Plan anlegen" usable; a chip click then refetches instead of
opening the editor from the stale cached list (the /plans row actions stay
disarmed in the same situation).

**Occurrence semantics**: the server expands (single source of truth); the
calendar renders and reports states — `erwartet` (chip by category color),
`überfällig` (past due, unmatched — destructive), `gebucht` (✓ matched,
muted). Chip click opens the plan's edit dialog. Bank chips (`•` gebucht,
`◌` nicht gebucht) are informational: matching and the prediction stay booked-
only — a pending row shows dashed/hollow but never checks a plan off, and
the reconcile later turns it into its booked version (then the match fires).

**Dashboard prediction** (`app/page.tsx`): the daily prediction is always
on and always shows **two calendar months** (current month remainder + next
month); there is no toggle and no summary card. It honors the account filter
exactly (each owned account has its own automatic model; all accounts use the
aggregate model) and deliberately ignores content filters, because the
projection is anchored on absolute booked money — the same rationale as the
balance ([analytics.md](analytics.md)). The balance chart continues into a
**dashed daily projection line** (anchored at the last real point; post-dated
booked history is clipped at today, with actual rows beyond the horizon
appended after the projection), the
cashflow chart stacks **predicted bars** (translucent) on the actual bars
and, for a prediction-only month (no actual analytics row), also carries the
month's `bookedFuture` amount; an existing actual month already contains those
booked rows. The categories chart follows the actual filter and does not
re-add `bookedFuture` categories. A partial-month/status/category filter can
leave an existing actual month that omits some booked future rows; that edge
is a documented limitation of the filter-independent prediction overlay. Predicted
expenses carry the Ist outflow's negative sign so `stackOffset: "sign"` keeps
them below Ist expenses. A prediction request failure deliberately leaves the
analytics charts usable (no dashboard error state); a missing model still
returns the daily baseline, so the normal state is never an empty overlay.
The prediction hook serves no cross-account placeholder data: switching the
account filter blanks the overlay until the differently scoped read lands.

## Import lifecycle components

| Component                               | Role                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `components/drag-drop-provider.tsx`     | window-level drop overlay + upload                                                                                        |
| `components/active-import-provider.tsx` | discovers the newest active batch on load, 1 s polling while non-terminal, one-time terminal feedback, completion fan-out |
| `components/import-progress-pill.tsx`   | fixed bottom-center pill with stage + two progress bars, dismissible                                                      |
| `components/labeller-health-badge.tsx`  | header badge polling `/api/llm/health` every 30 s                                                                         |

**Restoring after a reload**: on every full page load the provider asks
`/api/imports/current` for the session user's newest active batch and up to ten
completed/failed outcomes finalized (`updatedAt`) in the last 24 hours (older
outcomes stay in the import history, which returns the latest 50 rows plus
up to 50 oldest and 50 newest active batches). Only the newest active batch
is restored when several coexist (a new upload may run while an older
`labeling` batch drains); the older run's outcome still lands on a later full
load while it is inside the window, and its history row's "Fortschritt
anzeigen" control stays reachable even when it is older than those 50 rows. An
active batch is shown immediately
through the `["import", id]` query placeholder and the 1 Hz poll resumes, so a
reload or freshly opened tab re-shows the pill (a stuck `labeling` batch keeps
doing so until the worker drains it or the pill is dismissed). A locally
started batch whose row is still loading shows a dismissible loading pill; a
history restore instead hands its row to `showBatch` as placeholder
data, so the pill is immediately usable and a dismissal records the run's real
`completedAt` epoch. A discovered row that 404s drops out of the active state
instead of leaving an invisible pill (and toast offset) behind.
On a browser that
already has an acknowledgment store, every outcome it has not acknowledged is
announced once, oldest first, with the completion/failure toast (a completed
batch whose missing-category summary is non-empty uses a warning toast, not a
green success) — including an older failure that predates a newer running
import. Toasts for
outcomes older than a minute carry the outcome's relative age (e.g.
`· vor 2 Std.`), whether they came from the bootstrap or a poll that resumed
later, so a stale outcome is not mistaken for a live one. A first visit in a
fresh browser instead silently acknowledges the history and only surfaces the
newest outcome when it is actionable: a failure, or a completion whose
missing-category summary is non-empty (that one uses the warning toast), so
opening the app on a new device does not replay a stack of stale "Import
abgeschlossen" toasts or an old failure that a later success superseded
([ADR-0039](adr/adr-0039-import-progress-restore.md)). The suppression never
swallows a batch this tab is already observing (a local upload whose 202
arrived before the bootstrap response, or the discovered active batch): that
terminal is live news and is announced even on a first visit.

For a terminal batch, the shared "ohne Kategorie" summary appears in the
completed/failed pill, the active card, the history row and the
completion/failure toast. It is computed as `labelsTotal − labelsDone`, i.e.
failed **and** exhausted-pending rows, and appends the failed share whenever
it is non-zero: a batch with 7 done, 1 failed and 2 exhausted-pending rows
reads "3 Zeilen ohne Kategorie, davon 1 fehlgeschlagen" everywhere it is shown
(and "1 Zeile ohne Kategorie" in the singular).

Failed batches translate the known persisted parser/job/upload messages
(restart sentinel, missing preamble/column, invalid row, unassignable account,
empty/oversized upload, internal error) to German in `lib/import/format.ts`;
an unrecognized technical message falls back to a generic German sentence
(the detail stays in the server log). Terminal pill/card summaries also append
the outcome's relative age; the history timestamp is labeled "Erstellt" and a
terminal row shows a neutral "Ende <time>", so neither is mistaken for the
other (a failed row's red badge and error line carry the outcome).

Outcomes are recorded in `localStorage` under a per-identity key
(`geldlage.import.acknowledged.<storageId>`) as
`{version: 1, savedAt, batches, ackedAt}`, where `batches` maps each batch id
to its status + `updatedAt` and `ackedAt` records when this browser last
acknowledged it (the persistence and merge rules live in
`lib/import/browser-store.ts`, not in the provider).
`<storageId>` is an opaque hash of the OIDC issuer + subject returned by the
bootstrap endpoint, not `users.id`: the numeric key is an `AUTOINCREMENT`
value that can be
recycled after a fresh-start DB wipe. The namespace derives from the
configured OIDC issuer, so changing `OIDC_ISSUER_URL` intentionally starts a
fresh browser namespace (acks/dismissals reset once). Writes are best-effort
read-merge-write and keep the newer marker when two tabs advanced the same
batch, so another tab's acknowledgments are not overwritten. If
`localStorage` is unavailable (or a quota-blocked write leaves a stale copy),
the same data falls back to `sessionStorage`; both copies carry a `savedAt`
timestamp (diagnostic only — reads union both copies).
Acknowledgment reads merge both copies (newest marker and newest action time
per batch, keeping the 25 most recently acknowledged), so a quota-blocked
copy cannot hide a marker the other one has. Trimming by action time, plus
touching every already-acknowledged outcome the bootstrap still returns,
prevents a marker-time trim from evicting a just-acknowledged older outcome
and replaying it on every load. A legacy copy without `ackedAt` ranks below
every real acknowledgment (relative legacy order still follows outcome time),
so a server clock ahead of the client cannot evict a fresh acknowledgment. Dismissal reads union both valid copies by batch id (highest
completion epoch) exactly like writes and explicit removals, so an entry that
exists only in the quota-frozen copy is not dropped and a corrupt or
unknown-version copy is ignored; the per-id tombstone/`entryAt` filter
suppresses removed entries. The union is trimmed to the 50 newest completion
epochs. A copy that cannot be written keeps the stale entry until it can be.
Keeping one marker per batch (rather than a single slot) means
acknowledging an older batch later cannot clobber a newer batch's marker and
replay its toast. The stores are bounded: the newest 25 acknowledgments and
the newest 50 persisted dismissals are kept, so an extremely long-lived
browser can replay an outcome or resurface a dismissal older than those caps.
Reads treat a marker at the same or a newer timestamp as covering an older
snapshot, except that a different status at the same millisecond is a real
transition (so a post-completion failure is not hidden), and a same-timestamp
merge prefers the failure marker; only a higher dismissal epoch is a new run.
An explicit "Fortschritt anzeigen" clears the entry for both tabs when both
copies are writable.
A show also writes a per-id tombstone to
`geldlage.import.dismissed-removed.<storageId>` (`{version: 1, savedAt, ids}`,
where `ids` maps batch id to removal time and the newest 50 are kept), so a
copy that never accepted the removal cannot resurrect the
entry on a later union while that tombstone remains readable in either copy;
the writer re-reads both copies first and carries only the tombstone it
intentionally adds or clears, so a concurrent show's clear is not undone by a
stale snapshot. The dismissal store additionally keeps a per-id
`entryAt` write time, so a later explicit dismissal wins over a show that was
queued before it and flushed afterwards. A never-completed dismissal keeps one
reserved slot so it cannot be evicted by a pile of completed runs.

Deleting a label or applying a label rule re-points owning completed batches
to `labeling`; the labels page invalidates the `["import"]`/`["imports"]`
queries, so an already-observed terminal pill that had stopped polling resumes
in the current tab and the next completion announces as a re-categorization
("Kategorisierung abgeschlossen" without the original import counts) instead
of only after a reload. A terminal batch the tab never mounted has no
per-batch query to resume; its history row's "Fortschritt anzeigen" control
restores it.

Dismissing the pill hides only that batch, not a different discovered import
that is still running. The active control is a minimize (minus) button, not a
cancel X, and hiding it confirms "Import läuft weiter" so a touch user who
never sees the title is not misled; a terminal/unknown hint keeps the X. The imports
history row for an active batch that is not already visible offers
**"Fortschritt anzeigen"**, which clears the persisted dismissal (and the
in-memory one), moves keyboard focus to the restored pill, and brings it back. An
active batch's dismissal is persisted per identity
(`geldlage.import.dismissed.<storageId>`, `{version: 1, savedAt, entries, entryAt}`) as
the batch id plus its `completedAt` completion epoch. Stage transitions do not
change that epoch, so a dismissal survives
reloads while the same run (including the re-point that follows a completion)
continues; when the run completes again the epoch advances, so a later
re-pointed run shows after a reload (the in-memory hide still applies in the
current tab). If the user dismissed the re-pointed run itself, it
stays hidden until that run completes again; a cross-tab write keeps the higher
`completedAt` epoch, so a stale tab cannot resurrect a run another tab
dismissed. The provider listens for `storage` events on the import keys and
re-reads the persisted stores, so another tab's dismissal or "Fortschritt
anzeigen" applies to a visible pill immediately rather than on the next
unrelated render (a terminal poll returning identical data does not render).
A deliberate in-memory show/dismiss in this tab still wins for the rest of the
tab session, as described above, so a conflicting earlier local action is not
overridden. Dismissals of terminal cards are
session-only: a terminal batch is never restored as an active card, and a
terminal dismissal is not persisted, so a later re-point is visible after a
reload. Within the current tab the in-memory dismissal still hides the batch,
including a re-point, as it does for any dismissal. Dismissing does **not** stop
observation — the discovered poll continues underneath (while the tab is
visible) so the eventual completion/failure toast still fires; for a batch
stuck in `labeling` that means one 1 Hz request until the worker drains it or
the tab closes. Only the known active stages (`parsing`/`importing`/`labeling`)
poll at 1 Hz; an unknown persisted status stops the loop, shows a German
"Unbekannter Status (raw)" badge with an unsupported-version hint, and keeps
the raw value in the history row (the history hint is reachable after a reload
even when the unknown row is not restored as active). Up to 25 locally started
batches stay observed for the rest of the tab session even after a newer local
import replaces them (the oldest is evicted; single-flight bounds import jobs,
not a lagging labeling backlog, so the cap is a deliberate response/request
bound). A discovered batch that
finishes while a local batch currently owns the pill is toasted and its
terminal card is suppressed; if the local pill was already dismissed, the
discovered batch is the visible pill and its terminal summary stays until the
user dismisses it.

**Accessibility/layering**: the pill is a labeled, focusable
(`tabIndex={-1}`) `region` with a visually hidden polite status that announces
the filename + stage on discovery and on active-stage changes (never on the
1 Hz counters; the effect only writes when the text actually changes.
Terminal outcomes are toast-only so they are not announced twice — unless
another tab already acknowledged the toast, in which case the visible terminal
card is announced once here, including its missing-category/error detail).
Both progress bars have
accessible names, the dismiss control is
labeled (an active batch's label includes "Import läuft weiter") and is 32px
instead of the old 24px target. Each history-row restore button names the
batch file it re-opens, focuses the restored pill, and hiding the pill moves
focus to that restore control when the imports row is on screen, otherwise to
the control that had keyboard focus before the pill was entered, and only as a
last resort to the `<main>` landmark (the dismiss control never strands focus
on `<body>` or jumps a keyboard user back to the top), and never steals focus
from a control or page area the user deliberately moved to. The loading pill
keeps focus on its replacement dismiss control when the row arrives only if
the user had not deliberately blurred; a successful history retry focuses the
stable "Import-Verlauf" heading only when the retry button still owned focus
(or its unmount lost focus). The same handoff runs when a cross-tab dismissal,
a vanished row, or the full-screen mobile dock opening unmounts the pill while
it owns focus: an open mobile dock's close control is preferred (so focus never
lands behind the overlay), then the history restore control, then the
pre-pill control, then `<main>`.
The pill sits
at `z-30` — below dialogs/sheets, above page content — and is not rendered at
all while the full-screen mobile agent dock (`z-50`) is open, so its controls
cannot remain focusable behind that overlay. On desktop it centers over the
page column, not
the viewport: the dock publishes its rendered width as `--agent-dock-width`
and the pill subtracts it (and caps its own width) so it cannot cover the chat
composer. The pill publishes its measured height as `--import-pill-height`;
the toast stack lifts by that height plus a gap and `<main>` reserves the same
bottom space, so a wrapped, zoomed or error-heavy pill does not cover the last
row or have a toast overlap its summary. The bottom-right toast stack also
subtracts the dock width and caps its 356px width to the remaining page
column, so it stays over the page instead of covering the composer or running
off-screen; while the full-screen mobile dock is open it moves to the
top-center below the dock header/close control instead of covering the
composer. Sonner's own container is labeled "Benachrichtigungen".

## Header nav & session chip

`app/layout.tsx` composes the sticky header: left `AppNav` (desktop links,
`hidden sm:flex`), right group `LabellerHealthBadge` → `ThemeToggle` →
`HeaderUserChip` → `MobileNav`. The user chip
([components/user-chip.tsx](../components/user-chip.tsx)) shows name/email +
logout form on desktop (`hidden sm:flex`, icon-only below `md`); on mobile
(< sm) the hamburger sheet ([components/mobile-nav.tsx](../components/mobile-nav.tsx))
carries the user identity and a full-width "Abmelden" button in a footer
instead. Both `HeaderUserChip` and `MobileNav` call
[useSessionUser](../components/user-session.tsx) — the `/api/me` fetch is
deduplicated module-level (one request for all callers; logout is a full
page navigation, so no cache invalidation is needed). Logout is a plain
HTML form POST to `/auth/logout` (302 → provider end-session), guarded by
the CSRF check in [lib/auth/guard.ts](../lib/auth/guard.ts).

## Chart zoom

[hooks/use-chart-zoom.ts](../hooks/use-chart-zoom.ts) implements
pinch/wheel zoom + drag pan on the time-series charts: a non-passive wheel
listener (so `preventDefault` works), anchor-based scaling around the cursor,
drag-to-pan with bounds clamping, and a `resetKey` so a dataset/filter change
resets the window.

## Category colors

Every label gets a **permanent, unique** display color, stored in
`categories.color` (unique index; NULL only as legacy fallback). Colors are
allocated at creation inside the insert transaction
([lib/category-colors.ts](../lib/category-colors.ts)
`pickCategoryColor`): the first unused entry of the curated 12-color oklch
palette, then procedurally generated colors (golden-ratio hue walk, never
gray, picking the candidate farthest from all used colors). Existing DBs are
backfilled deterministically in `id ASC` order on startup. `null`
(unlabeled) is gray. The badge mixes the color via a CSS custom property +
`color-mix()` (`@utility category-badge` in `app/globals.css`). Rendering
falls back to a golden-ratio hash (`getCategoryColor`) only for legacy NULL
rows.

## Language

The UI is German-only (matching the DKB domain vocabulary — see the
[glossary](README.md#glossary)), while the **LLM label language** is
configurable via `LLM_LANGUAGE` (ISO 639-1, default `de`). No i18n framework
is used; strings are inline.

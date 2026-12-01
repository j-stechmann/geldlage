# ADR-0039: Import-progress restore, browser-scoped outcome acknowledgments

_Status: accepted · Date: 2026-12-01_

## Context

The import pill lived only in the tab that uploaded the file. A reload, a new
tab, or a server restart (which deliberately leaves `labeling` batches alive,
[ADR-0011](adr-0011-startup-recovery.md)) lost all progress feedback; a
completion/failure that landed while the page was away was silently dropped,
and a stuck `labeling` batch stayed invisible until the user found the imports
history. The client already polls `GET /api/imports/[id]` at 1 Hz while a
batch is non-terminal ([ADR-0010](adr-0010-single-flight-import.md)), so the
problem is discovery, not progress transport.

## Decision

1. **One page-load bootstrap endpoint.** `GET /api/imports/current` returns
   the session identity's newest `parsing`/`importing`/`labeling` batch, plus
   the newest 10 `completed`/`failed` outcomes whose `updatedAt` (when the
   outcome became final) is in the last 24 hours, newest first with a
   deterministic `id` tie-break. Only the newest active batch is returned;
   an older active run (several can coexist) is reachable through the import
   history's **"Fortschritt anzeigen"** control — the history endpoint returns
   the latest 50 rows **plus** up to 50 oldest and 50 newest active batches, so
   both an old stuck run and a newer fan-out run stay reachable even when the
   history window has moved on. Every row is decorated with
   live label counters from **one** grouped read; the endpoint runs on every
   full page load because the provider is mounted in the root layout. It
   returns no cutoff for active batches: a stuck `labeling` batch must still
   restore when it is the newest active one (older active runs use the
   history restore control described below).
   The response shape lives in `lib/contracts/imports.ts` (ADR-0037 pattern).

2. **Opaque per-identity storage namespace.** The response carries
   `storageId`, a hash of the OIDC issuer + subject, not `users.id`. The
   numeric key is `AUTOINCREMENT` and is recycled after a fresh-start DB wipe
   (ADR-0032); browser storage must not be named by it. The namespace is used
   for two per-browser stores:
   - `geldlage.import.acknowledged.<storageId>` —
     `{version: 1, savedAt, batches: {batchId: "status:updatedAt"}, ackedAt: {batchId: ms}}`. One marker per
     batch (not a single slot) so acknowledging an older outcome cannot replay
     a newer one. A re-pointed batch (label deletion/rule apply flips it back
     to `labeling`) gets a newer marker and, when the browser still has the
     prior completion marker, announces its next completion as a
     re-categorization without the original import counts. A fresh browser that
     only sees the already-finished outcome has no prior marker and cannot
     distinguish the two; it gets the normal import copy (a fresh browser that
     loads while the re-pointed run is still active can detect the later
     `completedAt` change and still announces a re-categorization). Writes are read-merge-write, keeping the newer marker when two
     tabs advanced the same batch. Reads treat a marker at the same or a newer
     timestamp as already acknowledging an older snapshot, with one explicit
     exception: a different status at the same millisecond is a real
     transition (a post-completion failure must still be announced), and at
     equal timestamps a failure marker wins a merge. The store keeps the
     newest 25 acknowledgments by action time (`ackedAt`), not by outcome
     time: a re-pointed batch leaves a newer marker for a batch the server no
     longer returns, and a marker-time trim would evict a just-acknowledged
     older outcome and replay it on every load. Every outcome the bootstrap
     still returns that is already acknowledged is re-touched on load, so it
     stays ahead of older acknowledgments that are no longer surfaced. A
     legacy copy without `ackedAt` ranks its markers below every real
     acknowledgment (relative legacy order still follows the outcome time),
     so a server clock ahead of the client cannot evict a fresh
     acknowledgment. Written to `localStorage` and mirrored to
     `sessionStorage`; both copies carry `savedAt` for diagnostics — reads
     union both. Acknowledgment reads merge both copies (newest marker per
     batch, newest action time per batch), so private mode or a quota-blocked
     copy cannot hide a marker the other copy still has.
   - `geldlage.import.dismissed.<storageId>` —
     `{version: 1, savedAt, entries, entryAt}`, where `entries` is the batch
     id + completion epoch and `entryAt` is the time of the last explicit
     dismissal write per id.
     An **active** dismissal stores the batch's `completedAt` epoch; the pill
     stays hidden across reloads and stage transitions while that epoch is
     unchanged. `completedAt` is the last completion epoch: a re-point keeps
     it until the next completion, so dismissing a re-pointed run covers that
     run, and a run that completes again gets a new epoch (a later re-point
     shows after a reload; the in-memory hide still applies for the rest of
     the session). This avoids comparing a client wall clock with a server
     timestamp. **Terminal** card dismissals are session-only: a terminal
     batch is never restored as an active card, and a terminal dismissal is not
     persisted, so a later re-point is visible after a reload. Within the
     current tab session the in-memory dismissal still hides the batch,
     including a re-point, as it does for any dismissal. The store keeps the
     newest 50 entries. The imports history row for an active batch that is
     not already visible offers a **"Fortschritt anzeigen"** control that
     removes the persisted entry from both storage copies (when writable; the
     in-memory dismissal always clears), focuses the pill, and re-opens it
     (the history row itself is passed as placeholder
     data, so the pill is immediately usable and a dismissal records the run's
     real epoch). The active control is a minimize (minus) button that confirms
     "Import läuft weiter"; only a terminal/unknown-status hint uses the close
     X. Hiding moves focus to the history restore control when present, else
     to the control that had keyboard focus before the pill, else to the main
     landmark — never `<body>` or a jump back to the page top. Writes, removals
     and reads union both storage copies by batch id (keeping the higher
     `completedAt` epoch); reads never prefer one copy by `savedAt`, so an
     entry that exists only in a quota-frozen copy is not dropped. Writes and
     removals rewrite both and trim to the newest 50 epochs; reads trim the
     union to the same bound and treat a persisted epoch as covering the same or an older
     snapshot, and only a higher live epoch as a new run, so a stale tab
     cannot resurrect a batch dismissed for a newer run (an explicit
     "Fortschritt anzeigen" still clears it). The provider listens for
     `storage` events on the import keys, so another tab's dismissal/show is
     reflected in a visible pill immediately (a terminal poll with unchanged
     data does not otherwise re-render); a deliberate in-memory show/dismiss in
     this tab still wins for the rest of the tab session. Each entry's `entryAt` makes the
     last explicit action win when a queued show flushes after another tab's
     later dismissal. An explicit show also records a tombstone in
     `geldlage.import.dismissed-removed.<storageId>`
     (`{version: 1, savedAt, ids}`, where `ids` maps batch id to removal time
     and the newest 50 are kept) so a quota-frozen copy that never accepted the
     removal cannot resurrect the entry on a later union while that tombstone
     stays readable in either copy; a later explicit dismissal clears that
     id's tombstone. A write carries only the tombstones it intentionally adds
     or clears; it re-reads both copies first, so a concurrent show's clear is
     never undone by a stale snapshot. A `null` (never
     completed) dismissal reserves one of the 50 slots so a pile of completed
     runs cannot evict an active first import.

3. **Announcement policy.** A browser with an existing ack store announces
   every unacknowledged outcome in the window, oldest first; toasts for outcomes
   older than a minute carry the outcome's relative age so a stale outcome is
   not mistaken for a live one, whichever path surfaced it. A first visit (no
   store yet) silently acknowledges the history and surfaces only the newest
   outcome when it is actionable — a failure, or a completion whose
   missing-category summary says rows still need a category — so a new device
   does not replay stale success toasts; the comparison includes a terminal
   this tab observed live before the bootstrap response, so an older failure
   cannot follow it. A terminal for a batch this tab is already observing — a
   local upload whose 202 arrived in time, or the discovered active batch — is
   always announced even on a first visit: suppressing the user's own live
   outcome as "history" would silently swallow the completion/failure.
   Terminal cards are otherwise toast-only so a transition is not announced
   twice; when the shared acknowledgment suppresses the toast because another
   tab already announced it, a tab that displays the finished card announces
   its filename + terminal stage and missing-category/error detail once
   through the pill's live region instead of leaving a screen-reader user with
   a silent visual change. Only a real text change reaches the live region, so
   the 1 Hz counter polls stay silent. A freshly
   loaded page writes an empty store so the next completion is not mistaken
   for a first visit.

4. **Observation, not just display.** Up to 25 locally started batches stay
   observed for the tab session (the oldest is evicted), and the discovered
   batch is observed independently. Single-flight bounds concurrent import
   jobs, not a lagging labeling backlog, so the cap is a deliberate
   response/request bound: an evicted active run still appears in history
   (restore while active) and its terminal outcome is replayed by the next
   page-load bootstrap if it completes inside the outcome window.
   A row that 404s is dropped instead of leaving an invisible active pill.
   Dismissing the pill does not stop its 1 Hz poll, so a
   completion/failure still toasts after dismissal or after a newer local
   import replaced it. A terminal card for a discovered batch that finishes
   while a local batch currently owns the pill is suppressed; if no local
   batch owns the pill, the terminal summary stays until dismissed. A
   terminal query has stopped polling, so the labels page and the manual
   label retry invalidate the import queries when a label/rule change or
   revived exhausted rows can re-point a completed (or retried failed) batch;
   the query then sees `labeling` again and resumes its 1 Hz poll in the
   current tab (backing off to 30 s while that request keeps failing).
   Provider-side bookkeeping stays bounded too: history placeholders follow
   the 25 locally started batches, re-run flags cover those 25 plus the
   independently observed discovered batch, and the explicit in-memory
   dismiss/show overrides, self-toasted markers and announced-terminal keys
   are FIFO-capped at 500 actions per tab. These sets only ever hold batches
   the user actually interacted with, never server rows.

## Alternatives considered

- **Server-side ack/dismiss tables** — adds write traffic and user state for
  a purely presentational concern; a browser-local store is enough and keeps
  the endpoint read-only.
- **`sessionStorage` only** — loses dedupe across tabs and reloads in a new
  tab; used only as the availability fallback.
- **Single ack slot** — an older batch acknowledged later would clobber a
  newer marker and replay its toast.
- **Dismissal time vs. server `updatedAt`** — mixes clocks and conflates a
  stage transition with a new run; the `completedAt` epoch is the completion
  identity, which advances only when the batch actually finishes again.
- **Age cutoff for active batches** — would hide exactly the stuck `labeling`
  batch this feature exists to restore. The cost is bounded to one 1 Hz
  request per observed active batch per visible tab, backing off
  exponentially (max 30 s) while `/api/imports/[id]` keeps failing.

## Consequences

- Positive: progress and missed outcomes survive reloads/new tabs; a stuck
  labeling batch is visible; no server-side per-user UI state; the bootstrap
  adds one grouped counter query plus two bounded ordered reads per page load.
- Negative: acknowledgments/dismissals are per browser, not synced across
  devices; storage unavailability degrades to in-memory dedupe for the current
  tab session; the ack/dismissal stores keep only the newest 25 acknowledgments
  and 50 dismissals, so
  an extremely long-lived browser can replay an outcome or resurface a
  dismissal older than those caps; changing `OIDC_ISSUER_URL` starts a fresh
  namespace (acks/dismissals reset once); a stuck batch keeps polling at 1 Hz
  while a tab is visible until it drains or the tab closes; only the newest
  active batch is shown when several coexist (an older labeling run's
  in-session completion is announced on the next full load if still inside the
  outcome window).

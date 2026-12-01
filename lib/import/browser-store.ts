/**
 * Client-side import-progress persistence (ADR-0039).
 *
 * Versioned localStorage keys, mirrored to sessionStorage, scoped by the
 * opaque per-identity storage id returned by GET /api/imports/current. Kept
 * out of the provider so the persistence/merge rules have one owner and can
 * be reasoned about independently of React.
 */
import {
  IMPORT_RECENT_OUTCOME_LIMIT,
  type ImportBatchRow,
} from "@/lib/contracts/imports"

/**
 * Terminal outcomes this browser has already announced, scoped per stable
 * browser-storage namespace (OIDC issuer+subject, not a recyclable DB id).
 * Keyed by batch id rather than a single slot: discovery replays the
 * unacknowledged outcomes in the server window, and acknowledging an older
 * batch later must not overwrite a newer batch's marker (which would replay
 * the newer toast on the next load). The value keeps status + updatedAt so a
 * re-pointed batch (label deletion flips it back to `labeling`) announces its
 * next completion again.
 */
const ACK_KEY_PREFIX = "geldlage.import.acknowledged"
const DISMISSED_KEY_PREFIX = "geldlage.import.dismissed"
/** Keep comfortably above the server's replayed outcome window. */
const MAX_TRACKED_BATCHES = Math.max(25, IMPORT_RECENT_OUTCOME_LIMIT * 2)
const MAX_TRACKED_DISMISSALS = 50

export interface AckStore {
  /**
   * Schema version; unknown versions are treated as "no store" (first visit).
   * `ackedAt` was added compatibly inside version 1: a legacy copy without it
   * still dedupes, so a bump would only lose acks.
   */
  version: number
  batches: Record<string, string>
  /**
   * When this browser last acknowledged each batch's marker. Trimming is by
   * this order (the newest acknowledgments), not by the outcome's
   * `updatedAt`: a re-pointed batch can leave a newer marker behind for a
   * batch the server no longer returns, and comparing outcome times would
   * then evict a just-acknowledged older outcome and replay it on every load.
   * Legacy/unversioned copies carry no action time: they rank below every real
   * acknowledgment (relative order still follows the outcome time), so a
   * server clock ahead of the client cannot evict a fresh acknowledgment.
   */
  ackedAt: Record<string, number>
}

const ACK_STORE_VERSION = 1

export function emptyAckStore(): AckStore {
  return { version: ACK_STORE_VERSION, batches: {}, ackedAt: {} }
}

function ackStorageKey(storageId: string): string {
  return `${ACK_KEY_PREFIX}.${storageId}`
}

/**
 * `localStorage` is shared across tabs and survives reloads; `sessionStorage`
 * is the per-tab fallback when localStorage is unavailable (private mode /
 * quota). Both copies are written; `savedAt` is retained as a diagnostic
 * timestamp only — reads union both copies and never choose one by it.
 */
function readRaw(area: "local" | "session", key: string): string | null {
  try {
    const storage = area === "local" ? localStorage : sessionStorage
    return storage.getItem(key)
  } catch {
    return null
  }
}

function writeRaw(area: "local" | "session", key: string, value: string) {
  try {
    const storage = area === "local" ? localStorage : sessionStorage
    storage.setItem(key, value)
  } catch {
    // Best-effort: the other copy, or the in-memory store, still carries it.
  }
}

function writeStorage(key: string, value: string) {
  // Write both: the shared copy for other tabs, the per-tab copy so a quota
  // failure on one does not lose the newest acknowledgments/dismissals.
  writeRaw("local", key, value)
  writeRaw("session", key, value)
}

function dismissedStorageKey(storageId: string): string {
  return `${DISMISSED_KEY_PREFIX}.${storageId}`
}

export interface DismissedEntry {
  id: string
  /**
   * The batch's `completedAt` when it was dismissed while active. `null`
   * covers a first run that has never completed. `completedAt` is the last
   * completion epoch: stage transitions (and the re-point that follows a
   * completion) keep it until the next completion. Comparing it — not a wall
   * clock — keeps a dismissal stable across reloads and stage transitions,
   * while a run that completes again gets a new epoch and a later re-point
   * shows.
   */
  completedAt: string | null
}

interface DismissedStore {
  version: number
  entries: DismissedEntry[]
  /** Per-id time of the last explicit dismissal write (tombstone precedence). */
  entryAt?: Record<string, number>
}

interface DismissedState {
  entries: DismissedEntry[]
  entryAt: Record<string, number>
}

const DISMISSED_STORE_VERSION = 1
const REMOVED_KEY_PREFIX = "geldlage.import.dismissed-removed"
const REMOVED_STORE_VERSION = 1

interface RemovedStore {
  version: number
  ids: Record<string, number>
}

function removedStorageKey(storageId: string): string {
  return `${REMOVED_KEY_PREFIX}.${storageId}`
}

function parseRemoved(raw: string | null): Record<string, number> | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as { version?: unknown; ids?: unknown } | null
    if (
      !value ||
      typeof value !== "object" ||
      value.version !== REMOVED_STORE_VERSION ||
      !value.ids ||
      typeof value.ids !== "object" ||
      Array.isArray(value.ids)
    ) {
      return null
    }
    const ids: Record<string, number> = {}
    for (const [id, at] of Object.entries(value.ids)) {
      if (typeof at === "number" && Number.isFinite(at)) ids[id] = at
    }
    return ids
  } catch {
    return null
  }
}

/** Union tombstones from both copies, keeping the newest removal time. */
function readRemoved(storageId: string): Record<string, number> {
  const key = removedStorageKey(storageId)
  const ids: Record<string, number> = {}
  for (const raw of [readRaw("local", key), readRaw("session", key)]) {
    const parsed = parseRemoved(raw)
    if (!parsed) continue
    for (const [id, at] of Object.entries(parsed)) {
      ids[id] = Math.max(ids[id] ?? 0, at)
    }
  }
  return ids
}

function writeRemoved(
  storageId: string,
  ids: Record<string, number>,
  cleared: Record<string, number> = {}
) {
  // Re-read at write time: another tab may have added a tombstone for an
  // unrelated id since the caller took its snapshot. Union instead of
  // overwriting so the concurrent removal is not erased.
  const merged = readRemoved(storageId)
  for (const [id, at] of Object.entries(ids)) {
    merged[id] = Math.max(merged[id] ?? 0, at)
  }
  // A deliberate re-dismissal clears this id's tombstone, but a newer
  // concurrent removal still wins.
  for (const [id, at] of Object.entries(cleared)) {
    if ((merged[id] ?? 0) <= at) delete merged[id]
  }
  const trimmed = Object.entries(merged)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TRACKED_DISMISSALS)
  const store: RemovedStore = {
    version: REMOVED_STORE_VERSION,
    ids: Object.fromEntries(trimmed),
  }
  writeStorage(
    removedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
}

function parseDismissedState(raw: string | null): DismissedState | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const store = value as {
      version?: unknown
      entries?: unknown
      entryAt?: unknown
    }
    if (
      store.version !== DISMISSED_STORE_VERSION ||
      !Array.isArray(store.entries)
    ) {
      return null
    }
    const entryAt: Record<string, number> = {}
    if (store.entryAt && typeof store.entryAt === "object") {
      for (const [id, at] of Object.entries(
        store.entryAt as Record<string, unknown>
      )) {
        if (typeof at === "number" && Number.isFinite(at)) entryAt[id] = at
      }
    }
    // Dedupe by id, keeping the highest epoch: a corrupt/hand-edited store
    // must not shadow a newer dismissal with an older duplicate entry.
    const byId = new Map<string, DismissedEntry>()
    for (const item of store.entries) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as { id?: unknown }).id !== "string"
      ) {
        continue
      }
      const completedAt = (item as { completedAt?: unknown }).completedAt
      if (
        completedAt !== undefined &&
        completedAt !== null &&
        typeof completedAt !== "string"
      ) {
        continue
      }
      const id = (item as { id: string }).id
      const entry: DismissedEntry = { id, completedAt: completedAt ?? null }
      const existing = byId.get(id)
      if (
        !existing ||
        (entry.completedAt ?? "") >= (existing.completedAt ?? "")
      ) {
        byId.set(id, entry)
      }
    }
    return { entries: [...byId.values()], entryAt }
  } catch {
    return null
  }
}

/**
 * Re-read both dismissal copies immediately before a final write and union in
 * anything another tab added since this mutation took its snapshot. The store
 * API is still best-effort (localStorage has no atomic compare-and-set), but
 * this closes the wide window between the initial merge and the write so an
 * unrelated concurrent dismissal is not silently overwritten.
 *
 * `protectedIds` are the ids this action just added; they keep a slot even
 * when their completion epoch is old. `removedIds` maps explicit removals to
 * their action time so a fresher cross-tab re-dismissal can still survive.
 */
function finalizeDismissedWrite(
  storageId: string,
  entries: DismissedEntry[],
  entryAt: Record<string, number>,
  options: {
    protectedIds?: ReadonlySet<string>
    removedIds?: Record<string, number>
  } = {}
): { entries: DismissedEntry[]; entryAt: Record<string, number> } {
  const protectedIds = options.protectedIds ?? new Set<string>()
  const removedIds = options.removedIds ?? {}
  const freshStates = readDismissedCopies(storageId)
  const freshEntries = mergeDismissedCopies(freshStates)
  const freshEntryAt = mergeEntryAt(freshStates)
  const merged = new Map<string, DismissedEntry>()
  for (const entry of entries) merged.set(entry.id, entry)
  for (const entry of freshEntries) {
    const removalAt = removedIds[entry.id]
    if (removalAt !== undefined && (freshEntryAt[entry.id] ?? 0) <= removalAt) {
      continue
    }
    const existing = merged.get(entry.id)
    if (!existing || (entry.completedAt ?? "") > (existing.completedAt ?? "")) {
      merged.set(entry.id, entry)
    }
  }
  const mergedEntryAt = { ...freshEntryAt }
  for (const [id, at] of Object.entries(entryAt)) {
    mergedEntryAt[id] = Math.max(mergedEntryAt[id] ?? 0, at)
  }
  for (const [id, removalAt] of Object.entries(removedIds)) {
    if ((mergedEntryAt[id] ?? 0) <= removalAt) merged.delete(id)
  }
  // A tombstone written after our snapshot still wins unless its id was
  // explicitly re-dismissed (or re-shown) at least as recently.
  const freshRemoved = readRemoved(storageId)
  for (const [id, removalAt] of Object.entries(freshRemoved)) {
    if ((mergedEntryAt[id] ?? 0) < removalAt) merged.delete(id)
  }
  const protectedEntries = [...merged.values()].filter((entry) =>
    protectedIds.has(entry.id)
  )
  const others = [...merged.values()].filter(
    (entry) => !protectedIds.has(entry.id)
  )
  const keepOther = Math.max(
    0,
    MAX_TRACKED_DISMISSALS - protectedEntries.length
  )
  const keptOthers =
    keepOther === 0 ? [] : trimDismissedEntries(others, keepOther)
  const finalEntries = [
    ...keptOthers,
    ...trimDismissedEntries(protectedEntries),
  ]
  const keptIds = new Set(finalEntries.map((entry) => entry.id))
  return {
    entries: finalEntries,
    entryAt: Object.fromEntries(
      Object.entries(mergedEntryAt).filter(([id]) => keptIds.has(id))
    ),
  }
}

export function readDismissed(storageId: string): DismissedEntry[] | null {
  // Union both valid copies, exactly like the write/remove paths. Preferring
  // one copy by `savedAt` would drop an entry that exists only in the other
  // (a quota-frozen write in one tab, an unrelated dismissal in another).
  // Removals are expressed by the per-id tombstone/entryAt filter inside
  // readDismissedCopies, not by an empty newer copy.
  const copies = readDismissedCopies(storageId)
  if (copies.length === 0) return null
  const merged = mergeDismissedCopies(copies)
  // Two divergent copies can hold disjoint entries, so trim the union as well:
  // reads must honor the same 50-entry bound as writes/removals. Keep the
  // merged order when it is already within the bound.
  return merged.length <= MAX_TRACKED_DISMISSALS
    ? merged
    : trimDismissedEntries(merged)
}

/**
 * Both copies for a mutation: an entry can exist only in the older copy
 * (quota-frozen write) while another exists only in the newer one, so merging
 * before writing must not drop either set.
 */
function readDismissedCopies(storageId: string): DismissedState[] {
  const key = dismissedStorageKey(storageId)
  const removed = readRemoved(storageId)
  const copies: DismissedState[] = []
  for (const raw of [readRaw("local", key), readRaw("session", key)]) {
    const state = parseDismissedState(raw)
    if (state === null) continue
    copies.push({
      entries: state.entries.filter(
        (entry) =>
          removed[entry.id] === undefined ||
          (state.entryAt[entry.id] ?? 0) >= removed[entry.id]
      ),
      entryAt: state.entryAt,
    })
  }
  return copies
}

/** Union by batch id, keeping the higher completion epoch. */
function mergeDismissedCopies(copies: DismissedState[]): DismissedEntry[] {
  const byId = new Map<string, DismissedEntry>()
  for (const { entries } of copies) {
    for (const entry of entries) {
      const existing = byId.get(entry.id)
      if (
        !existing ||
        (entry.completedAt ?? "") >= (existing.completedAt ?? "")
      ) {
        byId.set(entry.id, entry)
      }
    }
  }
  return [...byId.values()]
}

/** Union per-id dismissal write times, keeping the newest. */
function mergeEntryAt(copies: DismissedState[]): Record<string, number> {
  const entryAt: Record<string, number> = {}
  for (const state of copies) {
    for (const [id, at] of Object.entries(state.entryAt)) {
      entryAt[id] = Math.max(entryAt[id] ?? 0, at)
    }
  }
  return entryAt
}

/**
 * Keep the newest completion epochs, not whichever copy was merged last;
 * equal/null epochs keep insertion order. Used by reads, writes and removals
 * so a union can never grow past the documented 50-entry bound.
 */
function trimDismissedEntries(
  entries: DismissedEntry[],
  limit = MAX_TRACKED_DISMISSALS
): DismissedEntry[] {
  if (limit <= 0) return []
  // Real completion epochs have priority over never-completed (`null`)
  // loading dismissals, so a pile of first-run dismissals cannot evict a run
  // that completed at a real epoch. Keep one null slot when any exist (an
  // active first run still needs to stay hidden) and fill the rest by epoch.
  const nulls: DismissedEntry[] = []
  const completed: Array<{
    entry: DismissedEntry
    index: number
    time: string
  }> = []
  entries.forEach((entry, index) => {
    if (entry.completedAt === null) nulls.push(entry)
    else completed.push({ entry, index, time: entry.completedAt })
  })
  completed.sort((a, b) =>
    a.time === b.time ? a.index - b.index : a.time < b.time ? -1 : 1
  )
  const reservedNull = nulls.length > 0 ? 1 : 0
  const completedSlots = limit - reservedNull
  // `slice(-0)` returns the whole array, so a zero slot budget needs its own
  // branch: a partial trim (e.g. one reserved null slot plus no room left for
  // completed entries) must not keep every completed entry past the bound.
  const keepCompleted =
    completedSlots === 0 ? [] : completed.slice(-completedSlots)
  const nullSlots = limit - keepCompleted.length
  const keptNulls = nullSlots === 0 ? [] : nulls.slice(-nullSlots)
  return [...keptNulls, ...keepCompleted.map(({ entry }) => entry)]
}

export function isDismissedByEntry(
  entries: DismissedEntry[],
  batch: ImportBatchRow
): boolean {
  const entry = entries.find((candidate) => candidate.id === batch.id)
  if (!entry) return false
  // A persisted epoch covers every snapshot at the same or an older epoch:
  // another tab may have dismissed a run this tab has not polled yet, and a
  // stale tab must not resurrect it. A snapshot at a *higher* epoch is a
  // newer run and shows again. `null` (a never-completed first run) sorts
  // before every real ISO timestamp.
  return (entry.completedAt ?? "") >= (batch.completedAt ?? "")
}

export function writeDismissed(
  storageId: string,
  newlyDismissed: DismissedEntry[],
  dismissedAt = Date.now()
) {
  // Merge first, then protect only ids that are actually new: reserving a
  // slot for an id that replaces/skips an existing entry would evict an
  // unrelated dismissal for nothing.
  const removed = readRemoved(storageId)
  const states = readDismissedCopies(storageId)
  const existing = mergeDismissedCopies(states)
  const entryAt = mergeEntryAt(states)
  const existingIds = new Set(existing.map((entry) => entry.id))
  const merged = new Map<string, DismissedEntry>()
  for (const entry of existing) merged.set(entry.id, entry)
  const newIds = new Set<string>()
  const cleared: Record<string, number> = {}
  for (const entry of newlyDismissed) {
    const current = merged.get(entry.id)
    // A stale tab must not replace a newer completion epoch with an older one
    // (or with an un-completed `null`): the higher epoch is the newer run.
    if (current && (current.completedAt ?? "") > (entry.completedAt ?? "")) {
      continue
    }
    // A dismissal queued before discovery can be flushed after another tab's
    // later dismissal or "Fortschritt anzeigen". Its recorded action time must
    // not rewind the per-id write time or clear the later tombstone.
    if (dismissedAt < (entryAt[entry.id] ?? 0)) continue
    const removalAt = removed[entry.id]
    if (removalAt !== undefined && dismissedAt < removalAt) continue
    // An explicit re-dismissal clears the old removal tombstone and stamps a
    // per-id write time so a stale tombstone in a frozen copy cannot filter
    // this entry after any later unrelated write bumps the store-wide time.
    delete removed[entry.id]
    cleared[entry.id] = dismissedAt
    entryAt[entry.id] = dismissedAt
    if (!existingIds.has(entry.id)) newIds.add(entry.id)
    merged.delete(entry.id)
    merged.set(entry.id, entry)
  }
  const entries = [...merged.values()]
  const finalized = finalizeDismissedWrite(storageId, entries, entryAt, {
    protectedIds: newIds,
  })
  const store: DismissedStore = {
    version: DISMISSED_STORE_VERSION,
    ...finalized,
  }
  writeStorage(
    dismissedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
  // Only carry the tombstones this action intentionally clears. Passing the
  // whole `removed` snapshot read before the store write would re-add a
  // tombstone another tab cleared (a concurrent "Fortschritt anzeigen")
  // between our read and this write; `writeRemoved` re-reads the current
  // copies, so unrelated tombstones are preserved without that stale union.
  // With nothing to clear there is no reason to rewrite/re-trim the tombstone
  // store at all.
  if (Object.keys(cleared).length > 0) {
    writeRemoved(storageId, {}, cleared)
  }
}

/**
 * Undo a dismissal so the pill can be shown again. Union both storage copies
 * first (an entry can live only in the older/quota-frozen one), remove the
 * requested id, then write the union to both so a new tab cannot resurrect
 * it and unrelated dismissals are not dropped.
 */
export function removeDismissed(
  storageId: string,
  id: string,
  removedAt = Date.now()
) {
  const copies = readDismissedCopies(storageId)
  if (copies.length === 0) return
  // Nothing to clear: do not create a tombstone for an id that was never
  // persisted (showBatch calls this unconditionally). A needless tombstone
  // would then need a successful clear in every copy.
  if (!copies.some((state) => state.entries.some((entry) => entry.id === id))) {
    return
  }
  const entryAt = mergeEntryAt(copies)
  // A show only clears a dismissal that existed when the user clicked it. A
  // later cross-tab dismissal must win even if this queued show flushes later.
  const removeEntry = (entryAt[id] ?? 0) <= removedAt
  if (removeEntry) delete entryAt[id]
  const entries = mergeDismissedCopies(copies).filter(
    (entry) => !(removeEntry && entry.id === id)
  )
  const finalized = finalizeDismissedWrite(storageId, entries, entryAt, {
    removedIds: removeEntry ? { [id]: removedAt } : {},
  })
  const store: DismissedStore = {
    version: DISMISSED_STORE_VERSION,
    ...finalized,
  }
  writeStorage(
    dismissedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
  // Remember the removal so a later unrelated union cannot resurrect the
  // entry from a quota-frozen copy that never accepted this write. Never
  // overwrite a newer tombstone written by another tab. Pass only this id:
  // writeRemoved re-reads the current copies, so a stale snapshot here must
  // not resurrect an unrelated tombstone another tab cleared.
  if (removeEntry) {
    writeRemoved(storageId, { [id]: removedAt })
  }
}

function markerFor(batch: ImportBatchRow): string {
  return `${batch.status}:${batch.updatedAt}`
}

export function isAcknowledged(
  store: AckStore,
  batch: ImportBatchRow
): boolean {
  const stored = store.batches[batch.id]
  if (stored === undefined) return false
  // A marker at a newer transition covers this (possibly stale) snapshot:
  // another tab may already have acknowledged the newer run, and replaying
  // the older transition after it would be a backwards toast. At the *same*
  // millisecond, a different status is a real transition (completed → failed
  // after a post-completion prune error), not the same run; compare the full
  // marker instead of the timestamp alone.
  const storedTime = markerTime(stored)
  const current = markerFor(batch)
  const currentTime = markerTime(current)
  if (storedTime !== currentTime) return storedTime > currentTime
  return stored === current
}

/**
 * Keep the most recently acknowledged markers up to MAX_TRACKED_BATCHES.
 * `ackedAt` is the action time, so a marker for an older outcome that the
 * user just acknowledged is not evicted by newer outcomes acknowledged
 * earlier (the defect a marker-time trim has).
 *
 * A legacy copy has no action time, so its markers carry none: they rank
 * below every real acknowledgment (a client clock behind the server's marker
 * time must not make a legacy marker look newer than a fresh acknowledgment).
 * Among themselves they keep the old newest-outcome order. Equal timestamps
 * keep insertion order (Array#sort is stable).
 */
function trimBatches(
  batches: Record<string, string>,
  ackedAt: Record<string, number> = {}
): AckStore {
  const entries = Object.entries(batches)
  if (entries.length <= MAX_TRACKED_BATCHES) {
    const nextAckedAt: Record<string, number> = {}
    for (const [id] of entries) {
      if (ackedAt[id] !== undefined) nextAckedAt[id] = ackedAt[id]
    }
    return { version: ACK_STORE_VERSION, batches, ackedAt: nextAckedAt }
  }
  const kept = entries
    .map(([id, marker], index) => ({
      id,
      marker,
      index,
      acked: ackedAt[id],
      outcome: markerTime(marker),
    }))
    .sort((a, b) => {
      if (a.acked !== undefined && b.acked !== undefined) {
        return a.acked === b.acked ? a.index - b.index : a.acked - b.acked
      }
      // A real acknowledgment always outranks a legacy marker.
      if (a.acked !== undefined) return 1
      if (b.acked !== undefined) return -1
      return a.outcome === b.outcome
        ? a.index - b.index
        : a.outcome < b.outcome
          ? -1
          : 1
    })
    .slice(-MAX_TRACKED_BATCHES)
  const next: Record<string, string> = {}
  const nextAckedAt: Record<string, number> = {}
  for (const { id, marker } of kept) {
    next[id] = marker
    if (ackedAt[id] !== undefined) nextAckedAt[id] = ackedAt[id]
  }
  return { version: ACK_STORE_VERSION, batches: next, ackedAt: nextAckedAt }
}

/**
 * Acknowledgment/dismissal markers are `${status}:${updatedAt}`. The status is
 * raw DB text (unknown values are valid), so it may itself contain a colon;
 * extract the ISO timestamp from the end instead of splitting on the first
 * colon. Legacy/malformed markers fall back to the old first-colon split.
 */
const ISO_AT_END =
  /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))$/

function splitMarker(marker: string): { status: string; time: string } {
  const match = ISO_AT_END.exec(marker)
  if (match) {
    const time = match[1]
    return {
      status: marker.slice(0, marker.length - time.length - 1),
      time,
    }
  }
  const separator = marker.indexOf(":")
  return separator === -1
    ? { status: marker, time: "" }
    : {
        status: marker.slice(0, separator),
        time: marker.slice(separator + 1),
      }
}

/** ISO-timestamp part of a `${status}:${updatedAt}` marker (sorts lexically). */
export function markerTime(marker: string): string {
  return splitMarker(marker).time
}

/** Status part of a `${status}:${updatedAt}` marker. */
export function markerStatus(marker: string): string {
  return splitMarker(marker).status
}

export function withAcknowledged(
  store: AckStore,
  batch: ImportBatchRow,
  acknowledgedAt = Date.now()
): AckStore {
  const batches = { ...store.batches }
  const ackedAt = { ...store.ackedAt }
  // Re-insert existing ids so object order stays "least recently acknowledged
  // first" and trimBatches evicts the oldest markers rather than a stale slot
  // position. Refresh the action time even for an already-acknowledged
  // marker: a bootstrap returns it again, and that touch keeps a returned
  // outcome ahead of older acknowledgments that are no longer surfaced.
  delete batches[batch.id]
  batches[batch.id] = markerFor(batch)
  ackedAt[batch.id] = acknowledgedAt
  return trimBatches(batches, ackedAt)
}

/**
 * Another tab may have advanced the same batch's marker (label deletion
 * re-points it to labeling, then it completes again). Never let this tab's
 * older in-memory marker overwrite that newer one; only move a key to the end
 * when its timestamp actually advances.
 */
export function mergeAckStores(base: AckStore, overlay: AckStore): AckStore {
  const batches = { ...base.batches }
  const ackedAt = { ...base.ackedAt }
  for (const [id, marker] of Object.entries(overlay.batches)) {
    const existing = batches[id]
    // Acknowledgment time is a per-id max, independent of which marker wins:
    // a full older copy must not evict a marker this tab just acknowledged,
    // while a newer cross-tab acknowledgment still refreshes the slot. A
    // legacy overlay has no action time and must not fabricate one.
    const overlayAck = overlay.ackedAt[id]
    if (overlayAck !== undefined) {
      ackedAt[id] = Math.max(ackedAt[id] ?? 0, overlayAck)
    }
    if (existing === undefined) {
      batches[id] = marker
    } else {
      const nextTime = markerTime(marker)
      const existingTime = markerTime(existing)
      // At the same millisecond a failed marker is the safer winner: a
      // post-completion failure must not be hidden behind the completion,
      // while the reverse (a retry's success) is still announced because
      // isAcknowledged compares the status at equal timestamps. The reverse
      // case can therefore be re-announced once; that duplicate is accepted
      // because hiding a post-completion failure would be worse.
      const sameTimeFailureWins =
        nextTime === existingTime &&
        markerStatus(marker) === "failed" &&
        markerStatus(existing) !== "failed"
      if (nextTime > existingTime || sameTimeFailureWins) {
        delete batches[id]
        batches[id] = marker
      }
    }
  }
  // Keep the capacity an invariant of the store API, not only of callers that
  // happen to go through `withAcknowledged`/`writeAckStore`.
  return trimBatches(batches, ackedAt)
}

function parseAckStore(raw: string | null): AckStore | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as {
      version?: unknown
      batches?: unknown
      ackedAt?: unknown
    } | null
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    // Missing version = the legacy unversioned shape from this branch's
    // earlier builds; an unknown future version is treated as no store (a
    // downgrade may reset it) rather than parsed as if it matched.
    if (value.version !== undefined && value.version !== ACK_STORE_VERSION) {
      return null
    }
    // A parseable object without the store's map is corrupt, not initialized:
    // treating `{}` as a store would bypass the first-visit suppression.
    if (
      !value.batches ||
      typeof value.batches !== "object" ||
      Array.isArray(value.batches)
    ) {
      return null
    }
    const batches: Record<string, string> = {}
    const ackedAt: Record<string, number> = {}
    for (const [id, marker] of Object.entries(value.batches)) {
      if (typeof marker === "string") {
        // Legacy copies (and seeds from before ackedAt) have no action time.
        // Leave it absent so trimBatches ranks them below every real
        // acknowledgment instead of mixing a server timestamp with the
        // client's action clock.
        batches[id] = marker
      }
    }
    if (
      value.ackedAt &&
      typeof value.ackedAt === "object" &&
      !Array.isArray(value.ackedAt)
    ) {
      for (const [id, at] of Object.entries(
        value.ackedAt as Record<string, unknown>
      )) {
        if (typeof at === "number" && Number.isFinite(at) && batches[id]) {
          ackedAt[id] = at
        }
      }
    }
    // Unknown fields are ignored; the presence of a parsed store is enough.
    return { version: ACK_STORE_VERSION, batches, ackedAt }
  } catch {
    return null
  }
}

/**
 * Both copies are mirrors of a cumulative store, so reads merge the union
 * (newest marker per batch) instead of discarding whichever `savedAt` is
 * older: a quota-blocked copy may be missing a marker the other one holds.
 */
function readAckStores(storageId: string): AckStore[] {
  const key = ackStorageKey(storageId)
  return [
    parseAckStore(readRaw("local", key)),
    parseAckStore(readRaw("session", key)),
  ].filter((store): store is AckStore => store !== null)
}

/** `null` means this browser has no persisted store for the identity yet. */
export function readAckStore(storageId: string): AckStore | null {
  const stores = readAckStores(storageId)
  if (stores.length === 0) return null
  return stores.reduce((merged, store) => mergeAckStores(merged, store))
}

/**
 * Drop one acknowledged marker. Used when a locally started batch turns out
 * to be the terminal outcome the first-visit bootstrap silently suppressed:
 * the upload's 202 can arrive after the bootstrap, so the live poll must be
 * able to announce the just-finished import instead of finding its own ack.
 */
export function removeAcknowledged(
  storageId: string,
  id: string,
  suppressedAt: string
): AckStore | null {
  const key = ackStorageKey(storageId)
  const drop = (store: AckStore) => {
    const marker = store.batches[id]
    if (marker !== undefined && markerTime(marker) <= suppressedAt) {
      delete store.batches[id]
      delete store.ackedAt[id]
    }
    return store
  }
  const initial = readAckStores(storageId)
  if (initial.length === 0) return null
  // Re-read immediately before writing (like writeAckStore) so a marker
  // another tab acknowledged since the first read is not erased by this
  // removal. A same-id marker at a newer timestamp survives the drop.
  const fresh = readAckStores(storageId)
  const source = (fresh.length > 0 ? fresh : initial).map(drop)
  const merged = source.reduce(
    (current, store) => mergeAckStores(current, store),
    emptyAckStore()
  )
  const trimmed = trimBatches(merged.batches, merged.ackedAt)
  writeStorage(key, JSON.stringify({ ...trimmed, savedAt: Date.now() }))
  return trimmed
}

/**
 * Read-merge-write: another tab may have acknowledged a batch since this
 * tab's last read, and overwriting would make it replay on the next load.
 * Merge both storage copies too, so a quota-frozen older copy cannot drop a
 * marker that only it still has.
 */
export function writeAckStore(storageId: string, store: AckStore) {
  const merged = readAckStores(storageId).reduce(
    (current, stored) => mergeAckStores(current, stored),
    store
  )
  const trimmed = trimBatches(merged.batches, merged.ackedAt)
  writeStorage(
    ackStorageKey(storageId),
    JSON.stringify({ ...trimmed, savedAt: Date.now() })
  )
}

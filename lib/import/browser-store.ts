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
  /** Schema version; unknown versions are treated as "no store" (first visit). */
  version: number
  batches: Record<string, string>
}

const ACK_STORE_VERSION = 1

export function emptyAckStore(): AckStore {
  return { version: ACK_STORE_VERSION, batches: {} }
}

function ackStorageKey(storageId: string): string {
  return `${ACK_KEY_PREFIX}.${storageId}`
}

/**
 * `localStorage` is shared across tabs and survives reloads; `sessionStorage`
 * is the per-tab fallback when localStorage is unavailable (private mode /
 * quota). Both copies carry a `savedAt` so a failed localStorage write does
 * not hide the newer session copy behind a stale-but-readable localStorage
 * value.
 */
function readRaw(area: "local" | "session", key: string): string | null {
  try {
    const storage = area === "local" ? localStorage : sessionStorage
    return storage.getItem(key)
  } catch {
    return null
  }
}

/** `savedAt` of a stored JSON value; 0 legacy, -1 absent, -2 corrupt. */
function storedAt(raw: string | null): number {
  if (raw === null) return -1
  try {
    const value = JSON.parse(raw) as { savedAt?: unknown } | null
    return typeof value?.savedAt === "number" ? value.savedAt : 0
  } catch {
    return -2
  }
}

function readStorage(key: string): string | null {
  const local = readRaw("local", key)
  const session = readRaw("session", key)
  // Prefer the explicitly newer copy; equal/absent timestamps keep the shared
  // localStorage value (cross-tab writes).
  if (session !== null && storedAt(session) > storedAt(local)) return session
  return local ?? session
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
}

const DISMISSED_STORE_VERSION = 1

function parseDismissed(raw: string | null): DismissedEntry[] | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const store = value as { version?: unknown; entries?: unknown }
    if (
      store.version !== DISMISSED_STORE_VERSION ||
      !Array.isArray(store.entries)
    ) {
      return null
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
    return [...byId.values()]
  } catch {
    return null
  }
}

export function readDismissed(storageId: string): DismissedEntry[] | null {
  return parseDismissed(readStorage(dismissedStorageKey(storageId)))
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
  newlyDismissed: DismissedEntry[]
) {
  const merged = new Map<string, DismissedEntry>()
  for (const entry of readDismissed(storageId) ?? []) {
    merged.set(entry.id, entry)
  }
  for (const entry of newlyDismissed) {
    const existing = merged.get(entry.id)
    // A stale tab must not replace a newer completion epoch with an older one
    // (or with an un-completed `null`): the higher epoch is the newer run.
    if (existing && (existing.completedAt ?? "") > (entry.completedAt ?? "")) {
      continue
    }
    // Re-insert so trim keeps the most recently dismissed ids; entries for
    // other batches keep their own completion epoch.
    merged.delete(entry.id)
    merged.set(entry.id, entry)
  }
  const store: DismissedStore = {
    version: DISMISSED_STORE_VERSION,
    entries: [...merged.values()].slice(-MAX_TRACKED_DISMISSALS),
  }
  writeStorage(
    dismissedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
}

/**
 * Undo a dismissal so the pill can be shown again. The newer copy may already
 * lack the entry while the older (or quota-frozen) copy still carries it;
 * mirroring the newer copy to both (not only writing when it changed) clears
 * the stale entry before a new tab can resurrect it.
 */
export function removeDismissed(storageId: string, id: string) {
  // The newer copy is authoritative for reads. Write its filtered entries to
  // *both* copies even when the id was absent there: the older/quota-frozen
  // copy may still carry the entry, and a new tab would otherwise resurrect
  // it. (If the newer copy had already removed another id, mirroring it also
  // propagates that removal.)
  const entries = readDismissed(storageId)
  if (!entries) return
  const store: DismissedStore = {
    version: DISMISSED_STORE_VERSION,
    entries: entries.filter((entry) => entry.id !== id),
  }
  writeStorage(
    dismissedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
}

function markerFor(batch: ImportBatchRow): string {
  return `${batch.status}:${batch.updatedAt}`
}

export function isAcknowledged(
  store: AckStore,
  batch: ImportBatchRow
): boolean {
  const stored = store.batches[batch.id]
  // A marker at the same or a newer transition covers this (possibly stale)
  // snapshot: another tab may already have acknowledged the newer run, and
  // replaying the older transition after it would be a backwards toast.
  return (
    stored !== undefined && markerTime(stored) >= markerTime(markerFor(batch))
  )
}

/** Keep the most recently acknowledged markers up to MAX_TRACKED_BATCHES. */
function trimBatches(batches: Record<string, string>): AckStore {
  const ids = Object.keys(batches)
  if (ids.length <= MAX_TRACKED_BATCHES) {
    return { version: ACK_STORE_VERSION, batches }
  }
  const kept: Record<string, string> = {}
  for (const id of ids.slice(ids.length - MAX_TRACKED_BATCHES)) {
    kept[id] = batches[id]
  }
  return { version: ACK_STORE_VERSION, batches: kept }
}

/** Timestamp part of a `${status}:${updatedAt}` marker. */
function markerTime(marker: string): string {
  const separator = marker.indexOf(":")
  return separator === -1 ? "" : marker.slice(separator + 1)
}

export function withAcknowledged(
  store: AckStore,
  batch: ImportBatchRow
): AckStore {
  const batches = { ...store.batches }
  // Re-insert existing ids so object order stays "least recently acknowledged
  // first" and trimBatches evicts the oldest markers rather than a stale slot
  // position.
  delete batches[batch.id]
  batches[batch.id] = markerFor(batch)
  return trimBatches(batches)
}

/**
 * Another tab may have advanced the same batch's marker (label deletion
 * re-points it to labeling, then it completes again). Never let this tab's
 * older in-memory marker overwrite that newer one; only move a key to the end
 * when its timestamp actually advances.
 */
export function mergeAckStores(base: AckStore, overlay: AckStore): AckStore {
  const batches = { ...base.batches }
  for (const [id, marker] of Object.entries(overlay.batches)) {
    const existing = batches[id]
    if (existing === undefined) {
      batches[id] = marker
    } else if (markerTime(marker) > markerTime(existing)) {
      delete batches[id]
      batches[id] = marker
    }
  }
  // Keep the capacity an invariant of the store API, not only of callers that
  // happen to go through `withAcknowledged`/`writeAckStore`.
  return trimBatches(batches)
}

function parseAckStore(raw: string | null): AckStore | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as {
      version?: unknown
      batches?: unknown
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
    for (const [id, marker] of Object.entries(value.batches)) {
      if (typeof marker === "string") batches[id] = marker
    }
    // Unknown fields are ignored; the presence of a parsed store is enough.
    return { version: ACK_STORE_VERSION, batches }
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
  const trimmed = trimBatches(merged.batches)
  writeStorage(
    ackStorageKey(storageId),
    JSON.stringify({ ...trimmed, savedAt: Date.now() })
  )
}

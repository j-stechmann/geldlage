"use client"

import * as React from "react"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "@/lib/api-fetch"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
} from "@/lib/import/format"
import { missingLabelCount } from "@/lib/import/progress"
import { importPollInterval, isTerminalImportStatus } from "@/lib/import/status"
import {
  IMPORT_RECENT_OUTCOME_LIMIT,
  type ImportBatchRow,
  type ImportBootstrapResponse,
} from "@/lib/contracts/imports"

interface ActiveImportContextValue {
  activeBatchId: string | null
  batch: ImportBatchRow | null
  startPolling: (batchId: string) => void
  showBatch: (batchId: string) => void
  clearActive: () => void
}

const ActiveImportContext = React.createContext<ActiveImportContextValue>({
  activeBatchId: null,
  batch: null,
  startPolling: () => {},
  showBatch: () => {},
  clearActive: () => {},
})

export function useActiveImport() {
  return React.useContext(ActiveImportContext)
}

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
const MAX_OBSERVED_BATCHES = 25

interface AckStore {
  /** Schema version; unknown versions are treated as "no store" (first visit). */
  version: number
  batches: Record<string, string>
}

const ACK_STORE_VERSION = 1

function emptyAckStore(): AckStore {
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

function writeStorage(key: string, value: string) {
  // Write both: the shared copy for other tabs, the per-tab copy so a quota
  // failure on one does not lose the newest acknowledgments/dismissals.
  try {
    localStorage.setItem(key, value)
  } catch {
    // Best-effort; sessionStorage below still carries this write.
  }
  try {
    sessionStorage.setItem(key, value)
  } catch {
    // Best-effort only; the in-memory store still dedupes within this tab.
  }
}

function dismissedStorageKey(storageId: string): string {
  return `${DISMISSED_KEY_PREFIX}.${storageId}`
}

interface DismissedEntry {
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
    const entries: DismissedEntry[] = []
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
      entries.push({
        id: (item as { id: string }).id,
        completedAt: completedAt ?? null,
      })
    }
    return entries
  } catch {
    return null
  }
}

function readDismissed(storageId: string): DismissedEntry[] | null {
  return parseDismissed(readStorage(dismissedStorageKey(storageId)))
}

function isDismissedByEntry(
  entries: DismissedEntry[],
  batch: ImportBatchRow
): boolean {
  const entry = entries.find((candidate) => candidate.id === batch.id)
  if (!entry) return false
  return entry.completedAt === (batch.completedAt ?? null)
}

function writeDismissed(storageId: string, newlyDismissed: DismissedEntry[]) {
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

/** Undo a dismissal so the pill can be shown again. */
function removeDismissed(storageId: string, id: string) {
  const entries = readDismissed(storageId)
  if (!entries) return
  const next = entries.filter((entry) => entry.id !== id)
  if (next.length === entries.length) return
  const store: DismissedStore = {
    version: DISMISSED_STORE_VERSION,
    entries: next,
  }
  writeStorage(
    dismissedStorageKey(storageId),
    JSON.stringify({ ...store, savedAt: Date.now() })
  )
}

function markerFor(batch: ImportBatchRow): string {
  return `${batch.status}:${batch.updatedAt}`
}

function isAcknowledged(store: AckStore, batch: ImportBatchRow): boolean {
  return store.batches[batch.id] === markerFor(batch)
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

function withAcknowledged(store: AckStore, batch: ImportBatchRow): AckStore {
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
function mergeAckStores(base: AckStore, overlay: AckStore): AckStore {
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
  return { version: ACK_STORE_VERSION, batches }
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

/** `null` means this browser has no persisted store for the identity yet. */
function readAckStore(storageId: string): AckStore | null {
  return parseAckStore(readStorage(ackStorageKey(storageId)))
}

/**
 * Read-merge-write: another tab may have acknowledged a batch since this
 * tab's last read, and overwriting would make it replay on the next load.
 */
function writeAckStore(storageId: string, store: AckStore) {
  const stored = parseAckStore(readStorage(ackStorageKey(storageId)))
  const merged = trimBatches(
    (stored ? mergeAckStores(stored, store) : store).batches
  )
  writeStorage(
    ackStorageKey(storageId),
    JSON.stringify({ ...merged, savedAt: Date.now() })
  )
}

function announceTerminalBatch(
  batch: ImportBatchRow,
  queryClient: QueryClient,
  ackStoreRef: { current: AckStore },
  storageId: string | null
) {
  // Re-read the persisted store first: another tab may have announced this
  // transition since this tab last looked. Discovery and the live poll can
  // also surface the same transition in either order; the first one announces
  // it, the rest stay quiet.
  if (storageId !== null) {
    const stored = readAckStore(storageId)
    if (stored) {
      ackStoreRef.current = mergeAckStores(ackStoreRef.current, stored)
    }
  }
  if (isAcknowledged(ackStoreRef.current, batch)) return
  // An outcome older than a minute carries its age whether it came from the
  // bootstrap or a poll that resumed after the tab was backgrounded.
  const age = importOutcomeAge(batch.updatedAt)
  const ageSuffix = age ? ` · ${age}` : ""
  if (batch.status === "completed") {
    const missing = missingLabelCount(batch)
    const missingSuffix = missing > 0 ? ` · ${missing} ohne Kategorie` : ""
    toast.success("Import abgeschlossen", {
      description: `${batch.rowsImported} neu, ${duplicateLabel(
        batch.rowsDuplicate
      )}${
        batch.rowsUpdated > 0 ? `, ${batch.rowsUpdated} aktualisiert` : ""
      } (${batch.fileName})${missingSuffix}${ageSuffix}`,
    })
    void queryClient.invalidateQueries({ queryKey: ["analytics"] })
    void queryClient.invalidateQueries({ queryKey: ["transactions"] })
    void queryClient.invalidateQueries({ queryKey: ["categories"] })
    void queryClient.invalidateQueries({ queryKey: ["labels"] })
    void queryClient.invalidateQueries({ queryKey: ["prediction"] })
  }
  if (batch.status === "failed") {
    toast.error("Import fehlgeschlagen", {
      description: `${batch.fileName}: ${importErrorText(batch.error)}${ageSuffix}`,
    })
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
  }
  const next = withAcknowledged(ackStoreRef.current, batch)
  ackStoreRef.current = next
  if (storageId !== null) writeAckStore(storageId, next)
}

function importBatchQuery(
  batchId: string,
  placeholder: ImportBatchRow | undefined
) {
  return {
    queryKey: ["import", batchId],
    // Show the discovery payload immediately; the query still refetches.
    placeholderData: () => placeholder,
    queryFn: async () => {
      const res = await apiFetch(`/api/imports/${batchId}`)
      // A vanished batch is terminal: stop the 1 Hz poll instead of hitting
      // a permanent 404 forever. Transient errors throw and retry.
      if (res.status === 404) return null
      if (!res.ok) {
        throw new Error(`imports/${batchId}: HTTP ${res.status}`)
      }
      return (await res.json()) as ImportBatchRow
    },
    refetchInterval: (query: { state: { data?: ImportBatchRow | null } }) => {
      if (query.state.data === null) return false
      return importPollInterval(query.state.data?.status)
    },
  }
}

/**
 * Tracks the most recent import batch: discovers the newest active batch on a
 * full page load (so a reload or a freshly opened tab resumes progress),
 * announces recent terminal outcomes the browser has not acknowledged yet
 * (on a first visit, only the newest failure), polls /api/imports/[id] every
 * second while non-terminal, invalidates analytics queries on completion, and
 * keeps the last terminal state visible until dismissed.
 */
export function ActiveImportProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const [manualBatchId, setManualBatchId] = React.useState<string | null>(null)
  const [observedManualIds, setObservedManualIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const [dismissedBatchIds, setDismissedBatchIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const dismissedRef = React.useRef<Set<string>>(new Set())
  /** Active dismissals recorded before discovery resolved their namespace. */
  const pendingDismissalsRef = React.useRef<DismissedEntry[]>([])
  /** Un-dismissals recorded before discovery resolved their namespace. */
  const pendingShownRef = React.useRef<Set<string>>(new Set())
  const queryClient = useQueryClient()
  const ackStoreRef = React.useRef<AckStore>(emptyAckStore())
  const storageIdRef = React.useRef<string | null>(null)

  const dismissBatches = React.useCallback(
    (items: Array<ImportBatchRow | string | null>) => {
      const added: DismissedEntry[] = []
      let changed = false
      for (const item of items) {
        if (item === null) continue
        const id = typeof item === "string" ? item : item.id
        if (dismissedRef.current.has(id)) continue
        dismissedRef.current.add(id)
        // The latest action wins: a dismissal after a queued re-show must not
        // be undone by the discovery flush.
        pendingShownRef.current.delete(id)
        changed = true
        if (typeof item === "string") {
          // Dismissed before its data arrived: a first run has no completion
          // epoch yet, so hide it if it is still active after a reload.
          added.push({ id, completedAt: null })
        } else if (!isTerminalImportStatus(item.status)) {
          added.push({ id, completedAt: item.completedAt ?? null })
        }
        // Terminal cards are session-only: a terminal batch is never restored
        // as active, and a later re-point must show the new run.
      }
      if (!changed) return
      setDismissedBatchIds(new Set(dismissedRef.current))
      if (added.length === 0) return
      const storageId = storageIdRef.current
      if (storageId !== null) {
        writeDismissed(storageId, added)
      } else {
        pendingDismissalsRef.current.push(...added)
      }
    },
    []
  )

  const {
    data: currentImport,
    isPending: currentImportPending,
    isError: currentImportError,
  } = useQuery<ImportBootstrapResponse | null>({
    // Deliberately outside the `["import", batchId]` prefix: discovery is
    // load-once (the effect below settles once), so an upload-flow
    // invalidation of `["import"]` must not trigger a discarded refetch.
    queryKey: ["import-current"],
    queryFn: async () => {
      const res = await apiFetch("/api/imports/current")
      // A 401 already bounces the browser to /auth/login; treat it as "no
      // data" rather than retrying a doomed request.
      if (res.status === 401) return null
      if (!res.ok) {
        throw new Error(`imports/current: HTTP ${res.status}`)
      }
      return (await res.json()) as ImportBootstrapResponse
    },
    staleTime: Infinity,
    // A transient blip at page load must not silently disable restore for the
    // whole tab; retry a couple of times and let reconnect refetch an errored
    // query.
    retry: 2,
  })

  const currentStorageId = currentImport?.storageId ?? null
  // Read the persisted ids during render so a dismissed batch is hidden on the
  // very first frame after discovery, not one effect/paint later. Do not
  // memoize: showBatch removes an entry and the next render must observe it,
  // otherwise a displaced re-shown batch stays hidden behind a stale read.
  const persistedDismissals =
    currentStorageId === null ? [] : (readDismissed(currentStorageId) ?? [])

  const discoveredActive = currentImport?.active ?? null
  const discoveredActiveId = discoveredActive?.id ?? null
  const manualDismissed =
    manualBatchId !== null && dismissedBatchIds.has(manualBatchId)
  const discoveredDismissed =
    discoveredActive !== null &&
    (dismissedBatchIds.has(discoveredActive.id) ||
      isDismissedByEntry(persistedDismissals, discoveredActive))
  const visibleDiscoveredId = discoveredDismissed ? null : discoveredActiveId

  const discoveryHandled = React.useRef(false)
  React.useEffect(() => {
    // Only settle discovery on a successful response; an errored bootstrap
    // stays eligible for the retry/reconnect refetch.
    if (discoveryHandled.current || currentImportPending || currentImportError)
      return
    if (!currentImport) return
    discoveryHandled.current = true

    const storageId = currentImport.storageId
    storageIdRef.current = storageId
    // Persist active dismissals recorded while this request was in flight
    // (storageId still unknown). They carry their original completion epoch,
    // so stage transitions cannot prematurely resurface the batch.
    if (pendingDismissalsRef.current.length > 0) {
      writeDismissed(storageId, pendingDismissalsRef.current)
      pendingDismissalsRef.current = []
    }
    if (pendingShownRef.current.size > 0) {
      for (const id of pendingShownRef.current) {
        removeDismissed(storageId, id)
      }
      pendingShownRef.current.clear()
    }

    // Fold in acks recorded before discovery resolved (a locally started
    // import can finish first), and persist on every successful discovery so
    // those in-memory acks survive a reload.
    const stored = readAckStore(storageId)
    const firstVisit = stored === null
    const store = mergeAckStores(stored ?? emptyAckStore(), ackStoreRef.current)
    ackStoreRef.current = store
    // Writing here (even when the window is empty) marks this browser as
    // initialized, so a completion that lands before the next load is replayed
    // then instead of being mistaken for a first visit.
    writeAckStore(storageId, store)

    // Announce every outcome the browser has not acknowledged, oldest first
    // so the newest toast ends up on top. This deliberately does not depend on
    // the newest batch: a failure that landed while a newer import was
    // running must still be surfaced.
    const allOutcomes = [...currentImport.recentOutcomes].sort(
      (a, b) =>
        a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)
    )
    const pending = allOutcomes.filter(
      (terminal) => !isAcknowledged(store, terminal)
    )

    if (firstVisit) {
      // A fresh browser must not replay history as if it just happened. Only
      // the newest outcome overall can still be news; surface it when it is a
      // failure (it may need user action), and silently acknowledge the rest.
      // "Overall" matters: a completion acknowledged in-memory before
      // discovery resolved still supersedes an older failure.
      const latest = allOutcomes.at(-1)
      for (const terminal of pending) {
        if (terminal.id === latest?.id && terminal.status === "failed") {
          announceTerminalBatch(terminal, queryClient, ackStoreRef, storageId)
        } else {
          ackStoreRef.current = withAcknowledged(ackStoreRef.current, terminal)
        }
      }
      writeAckStore(storageId, ackStoreRef.current)
      return
    }

    for (const terminal of pending) {
      announceTerminalBatch(terminal, queryClient, ackStoreRef, storageId)
    }
  }, [currentImport, currentImportPending, currentImportError, queryClient])

  // Observe every locally started batch for the rest of this tab session, not
  // just the one currently shown: a dismissed import B must still toast when
  // C replaces it. The discovered batch is observed as long as discovery
  // reports it, even after the pill was dismissed.
  const observedIds = React.useMemo(() => {
    const ids = new Set(observedManualIds)
    if (discoveredActiveId !== null) ids.add(discoveredActiveId)
    return [...ids]
  }, [observedManualIds, discoveredActiveId])
  const observedQueries = useQueries({
    queries: observedIds.map((batchId) =>
      importBatchQuery(
        batchId,
        batchId === discoveredActiveId
          ? (discoveredActive ?? undefined)
          : undefined
      )
    ),
  })
  const batchById = React.useMemo(() => {
    const map = new Map<string, ImportBatchRow | null>()
    observedIds.forEach((batchId, index) => {
      map.set(batchId, observedQueries[index]?.data ?? null)
    })
    return map
  }, [observedIds, observedQueries])
  const queryById = React.useMemo(() => {
    const map = new Map<string, (typeof observedQueries)[number]>()
    observedIds.forEach((batchId, index) => {
      const query = observedQueries[index]
      if (query) map.set(batchId, query)
    })
    return map
  }, [observedIds, observedQueries])
  // A locally started batch whose query settled to 404 (vanished row) must
  // not shadow the discovered batch with an empty pill.
  const manualQuery =
    manualBatchId === null ? undefined : queryById.get(manualBatchId)
  const manualUnavailable =
    manualQuery !== undefined &&
    (manualQuery.isError ||
      (manualQuery.isSuccess && manualQuery.data === null))
  const visibleManualId =
    manualDismissed || manualUnavailable ? null : manualBatchId
  const activeBatchId = visibleManualId ?? visibleDiscoveredId
  const batch =
    visibleManualId !== null
      ? (batchById.get(visibleManualId) ?? null)
      : visibleDiscoveredId !== null
        ? (batchById.get(visibleDiscoveredId) ?? null)
        : null

  const prevStatuses = React.useRef<Record<string, string>>({})
  React.useEffect(() => {
    for (const batchId of observedIds) {
      const observed = batchById.get(batchId)
      if (!observed) continue
      const previous = prevStatuses.current[observed.id]
      if (
        previous !== observed.status &&
        isTerminalImportStatus(observed.status)
      ) {
        announceTerminalBatch(
          observed,
          queryClient,
          ackStoreRef,
          storageIdRef.current
        )
        // A local batch currently owns the pill, so the discovered batch's
        // terminal card must not pop back after the local pill is dismissed.
        // The toast above still fires. If the local batch was already
        // dismissed, the discovered batch is the visible pill and its
        // terminal summary stays visible until dismissed.
        if (
          observed.id === discoveredActiveId &&
          visibleManualId !== null &&
          visibleManualId !== observed.id
        ) {
          dismissBatches([observed])
        }
      }
      prevStatuses.current[observed.id] = observed.status
    }
    // Drop statuses for ids no longer observed so the map cannot grow for the
    // lifetime of the tab.
    const observedSet = new Set(observedIds)
    for (const id of Object.keys(prevStatuses.current)) {
      if (!observedSet.has(id)) delete prevStatuses.current[id]
    }
  }, [
    batchById,
    discoveredActiveId,
    dismissBatches,
    observedIds,
    queryClient,
    visibleManualId,
  ])

  const startPolling = React.useCallback((batchId: string) => {
    setManualBatchId(batchId)
    setObservedManualIds((prev) => {
      const next = new Set(prev)
      // Refresh insertion order so the currently visible id is never the
      // eviction candidate; terminal ids stop polling on their own, but the
      // query stays mounted while observed.
      next.delete(batchId)
      next.add(batchId)
      while (next.size > MAX_OBSERVED_BATCHES) {
        const oldest = next.values().next().value
        if (oldest === undefined) break
        next.delete(oldest)
      }
      return next
    })
  }, [])

  const showBatch = React.useCallback(
    (batchId: string) => {
      dismissedRef.current.delete(batchId)
      pendingDismissalsRef.current = pendingDismissalsRef.current.filter(
        (entry) => entry.id !== batchId
      )
      setDismissedBatchIds(new Set(dismissedRef.current))
      const storageId = storageIdRef.current
      if (storageId !== null) {
        removeDismissed(storageId, batchId)
      } else {
        pendingShownRef.current.add(batchId)
      }
      startPolling(batchId)
    },
    [startPolling]
  )

  const clearActive = React.useCallback(() => {
    // Hide exactly the batch being dismissed. A tab-wide flag would also hide
    // a different discovered import that is still running. Pass the loaded
    // row when available so an active dismissal records its completion epoch.
    const toDismiss: Array<ImportBatchRow | string | null> = [
      batch ?? activeBatchId,
    ]
    // If discovery already saw the discovered batch finish while a local batch
    // owned the pill, do not resurrect its terminal card. If it finishes later,
    // the terminal effect below dismisses it then.
    if (visibleManualId !== null && discoveredActiveId !== null) {
      const discovered = batchById.get(discoveredActiveId)
      if (discovered && isTerminalImportStatus(discovered.status)) {
        toDismiss.push(discovered)
      }
    }
    dismissBatches(toDismiss)
  }, [
    activeBatchId,
    batch,
    batchById,
    discoveredActiveId,
    dismissBatches,
    visibleManualId,
  ])

  const value = React.useMemo(
    () => ({
      activeBatchId,
      batch: batch ?? null,
      startPolling,
      showBatch,
      clearActive,
    }),
    [activeBatchId, batch, startPolling, showBatch, clearActive]
  )

  return (
    <ActiveImportContext.Provider value={value}>
      {children}
    </ActiveImportContext.Provider>
  )
}

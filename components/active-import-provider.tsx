"use client"

import * as React from "react"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "@/lib/api-fetch"
import { duplicateLabel, importErrorText } from "@/lib/import/format"
import { isTerminalImportStatus, type ImportStatus } from "@/lib/import/status"

export interface ImportBatchState {
  id: string
  fileName: string
  status: ImportStatus
  error: string | null
  rowsTotal: number
  rowsImported: number
  rowsDuplicate: number
  rowsUpdated: number
  labelsTotal: number
  labelsDone: number
  labelsFailed: number
  createdAt: string
  updatedAt: string
}

interface CurrentImportResponse {
  userId: number
  active: ImportBatchState | null
  /** Newest terminal outcomes, newest first (bounded by the server window). */
  terminals: ImportBatchState[]
}

interface ActiveImportContextValue {
  activeBatchId: string | null
  batch: ImportBatchState | null
  startPolling: (batchId: string) => void
  clearActive: () => void
}

const ActiveImportContext = React.createContext<ActiveImportContextValue>({
  activeBatchId: null,
  batch: null,
  startPolling: () => {},
  clearActive: () => {},
})

export function useActiveImport() {
  return React.useContext(ActiveImportContext)
}

/**
 * Terminal outcomes this browser has already announced, scoped per user.
 * Keyed by batch id rather than a single slot: discovery replays the
 * unacknowledged outcomes in the server window, and acknowledging an older
 * batch later must not overwrite a newer batch's marker (which would replay
 * the newer toast on the next load). The value keeps status + updatedAt so a
 * re-pointed batch (label deletion flips it back to `labeling`) announces its
 * next completion again.
 */
const ACK_KEY_PREFIX = "geldlage.import.acknowledged"
const DISMISSED_KEY_PREFIX = "geldlage.import.dismissed"
const MAX_TRACKED_BATCHES = 25
const MAX_TRACKED_DISMISSALS = 50

interface AckStore {
  batches: Record<string, string>
}

function emptyAckStore(): AckStore {
  return { batches: {} }
}

function ackStorageKey(userId: number): string {
  return `${ACK_KEY_PREFIX}.${userId}`
}

/**
 * `localStorage` is shared across tabs and survives reloads; when it is
 * unavailable (private mode / quota), fall back to per-tab `sessionStorage`
 * so a reload in the same tab does not replay the same outcome.
 */
function readStorage(key: string): string | null {
  try {
    const value = localStorage.getItem(key)
    if (value !== null) return value
  } catch {
    // Fall through to sessionStorage.
  }
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
    return
  } catch {
    // Drop the stale localStorage copy (typically a quota failure) so the
    // next read prefers the sessionStorage fallback written below.
    try {
      localStorage.removeItem(key)
    } catch {
      // Storage is fully unavailable; sessionStorage may still work.
    }
  }
  try {
    sessionStorage.setItem(key, value)
  } catch {
    // Best-effort only; the in-memory store still dedupes within this tab.
  }
}

function dismissedStorageKey(userId: number): string {
  return `${DISMISSED_KEY_PREFIX}.${userId}`
}

interface DismissedEntry {
  id: string
  /** When the dismissal was written; `null` for legacy id-only entries. */
  at: string | null
}

function parseDismissed(raw: string | null): DismissedEntry[] | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as unknown
    if (!Array.isArray(value)) return null
    const entries: DismissedEntry[] = []
    for (const item of value) {
      if (typeof item === "string") {
        entries.push({ id: item, at: null })
      } else if (
        item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string"
      ) {
        const at = (item as { at?: unknown }).at
        entries.push({
          id: (item as { id: string }).id,
          at: typeof at === "string" ? at : null,
        })
      }
    }
    return entries
  } catch {
    return null
  }
}

function readDismissed(userId: number): DismissedEntry[] | null {
  return parseDismissed(readStorage(dismissedStorageKey(userId)))
}

function isDismissedByEntry(
  entries: DismissedEntry[],
  batchId: string,
  updatedAt: string
): boolean {
  const entry = entries.find((candidate) => candidate.id === batchId)
  if (!entry) return false
  // Legacy id-only entries and entries written before the batch last changed
  // stay hidden; a re-pointed/completed batch gets a newer updatedAt and
  // becomes visible again.
  return entry.at === null || updatedAt <= entry.at
}

function writeDismissed(userId: number, newlyDismissed: Iterable<string>) {
  const merged = new Map<string, DismissedEntry>()
  for (const entry of readDismissed(userId) ?? []) {
    merged.set(entry.id, entry)
  }
  const at = new Date().toISOString()
  for (const id of newlyDismissed) {
    // Re-insert so trim keeps the most recently dismissed ids. Only ids
    // dismissed by this call get a fresh `at`; older entries keep theirs so
    // dismissing another batch cannot hide a newer run of an earlier one.
    merged.delete(id)
    merged.set(id, { id, at })
  }
  writeStorage(
    dismissedStorageKey(userId),
    JSON.stringify([...merged.values()].slice(-MAX_TRACKED_DISMISSALS))
  )
}

function markerFor(batch: ImportBatchState): string {
  return `${batch.status}:${batch.updatedAt}`
}

function isAcknowledged(store: AckStore, batch: ImportBatchState): boolean {
  return store.batches[batch.id] === markerFor(batch)
}

/** Keep the most recently acknowledged markers up to MAX_TRACKED_BATCHES. */
function trimBatches(batches: Record<string, string>): AckStore {
  const ids = Object.keys(batches)
  if (ids.length <= MAX_TRACKED_BATCHES) return { batches }
  const kept: Record<string, string> = {}
  for (const id of ids.slice(ids.length - MAX_TRACKED_BATCHES)) {
    kept[id] = batches[id]
  }
  return { batches: kept }
}

/** Timestamp part of a `${status}:${updatedAt}` marker. */
function markerTime(marker: string): string {
  const separator = marker.indexOf(":")
  return separator === -1 ? "" : marker.slice(separator + 1)
}

function withAcknowledged(store: AckStore, batch: ImportBatchState): AckStore {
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
  return { batches }
}

function parseAckStore(raw: string | null): AckStore | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as { batches?: unknown } | null
    if (!value || typeof value !== "object") return null
    const batches: Record<string, string> = {}
    if (value.batches && typeof value.batches === "object") {
      for (const [id, marker] of Object.entries(value.batches)) {
        if (typeof marker === "string") batches[id] = marker
      }
    }
    // Unknown fields are ignored; the presence of a parsed store is enough.
    return { batches }
  } catch {
    return null
  }
}

/** `null` means this browser has no persisted store for the user yet. */
function readAckStore(userId: number): AckStore | null {
  return parseAckStore(readStorage(ackStorageKey(userId)))
}

/**
 * Read-merge-write: another tab may have acknowledged a batch since this
 * tab's last read, and overwriting would make it replay on the next load.
 */
function writeAckStore(userId: number, store: AckStore) {
  const stored = parseAckStore(readStorage(ackStorageKey(userId)))
  const merged = trimBatches(
    (stored ? mergeAckStores(stored, store) : store).batches
  )
  writeStorage(ackStorageKey(userId), JSON.stringify(merged))
}

function announceTerminalBatch(
  batch: ImportBatchState,
  queryClient: QueryClient,
  ackStoreRef: { current: AckStore },
  userId: number | null
) {
  // Re-read the persisted store first: another tab may have announced this
  // transition since this tab last looked. Discovery and the live poll can
  // also surface the same transition in either order; the first one announces
  // it, the rest stay quiet.
  if (userId !== null) {
    const stored = readAckStore(userId)
    if (stored) {
      ackStoreRef.current = mergeAckStores(ackStoreRef.current, stored)
    }
  }
  if (isAcknowledged(ackStoreRef.current, batch)) return
  if (batch.status === "completed") {
    toast.success("Import abgeschlossen", {
      description: `${batch.rowsImported} neu, ${duplicateLabel(
        batch.rowsDuplicate
      )}${
        batch.rowsUpdated > 0 ? `, ${batch.rowsUpdated} aktualisiert` : ""
      } (${batch.fileName})`,
    })
    void queryClient.invalidateQueries({ queryKey: ["analytics"] })
    void queryClient.invalidateQueries({ queryKey: ["transactions"] })
    void queryClient.invalidateQueries({ queryKey: ["categories"] })
    void queryClient.invalidateQueries({ queryKey: ["labels"] })
    void queryClient.invalidateQueries({ queryKey: ["prediction"] })
  }
  if (batch.status === "failed") {
    toast.error("Import fehlgeschlagen", {
      description: `${importErrorText(batch.error)} (${batch.fileName})`,
    })
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
  }
  const next = withAcknowledged(ackStoreRef.current, batch)
  ackStoreRef.current = next
  if (userId !== null) writeAckStore(userId, next)
}

function importBatchQuery(
  batchId: string,
  placeholder: ImportBatchState | undefined
) {
  return {
    queryKey: ["import", batchId],
    // Show the discovery payload immediately; the query still refetches.
    placeholderData: () => placeholder,
    queryFn: async () => {
      const res = await apiFetch(`/api/imports/${batchId}`)
      if (!res.ok) return null
      return (await res.json()) as ImportBatchState
    },
    refetchInterval: (query: { state: { data?: ImportBatchState | null } }) => {
      const status = query.state.data?.status
      return status && isTerminalImportStatus(status) ? false : 1000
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
  const dismissedIdsRef = React.useRef<ReadonlySet<string>>(new Set())
  const queryClient = useQueryClient()
  const ackStoreRef = React.useRef<AckStore>(emptyAckStore())
  const userIdRef = React.useRef<number | null>(null)

  const dismissBatches = React.useCallback((ids: Array<string | null>) => {
    const next = new Set(dismissedIdsRef.current)
    const added: string[] = []
    for (const id of ids) {
      if (id === null || next.has(id)) continue
      next.add(id)
      added.push(id)
    }
    if (added.length === 0) return
    dismissedIdsRef.current = next
    setDismissedBatchIds(next)
    const userId = userIdRef.current
    if (userId !== null) writeDismissed(userId, added)
  }, [])

  const {
    data: currentImport,
    isPending: currentImportPending,
    isError: currentImportError,
  } = useQuery<CurrentImportResponse | null>({
    queryKey: ["import-current"],
    queryFn: async () => {
      const res = await apiFetch("/api/imports/current")
      // A 401 already bounces the browser to /auth/login; treat it as "no
      // data" rather than retrying a doomed request.
      if (res.status === 401) return null
      if (!res.ok) {
        throw new Error(`imports/current: HTTP ${res.status}`)
      }
      return (await res.json()) as CurrentImportResponse
    },
    staleTime: Infinity,
    // A transient blip at page load must not silently disable restore for the
    // whole tab; retry a couple of times and let reconnect refetch an errored
    // query.
    retry: 2,
  })

  const currentUserId = currentImport?.userId ?? null
  // Read the persisted ids during render so a dismissed batch is hidden on the
  // very first frame after discovery, not one effect/paint later.
  const persistedDismissals = React.useMemo(
    () => (currentUserId === null ? [] : (readDismissed(currentUserId) ?? [])),
    [currentUserId]
  )

  const discoveredActive = currentImport?.active ?? null
  const discoveredActiveId = discoveredActive?.id ?? null
  const manualDismissed =
    manualBatchId !== null && dismissedBatchIds.has(manualBatchId)
  const discoveredDismissed =
    discoveredActive !== null &&
    (dismissedBatchIds.has(discoveredActive.id) ||
      isDismissedByEntry(
        persistedDismissals,
        discoveredActive.id,
        discoveredActive.updatedAt
      ))
  const visibleManualId = manualDismissed ? null : manualBatchId
  const visibleDiscoveredId = discoveredDismissed ? null : discoveredActiveId
  const activeBatchId = visibleManualId ?? visibleDiscoveredId

  const discoveryHandled = React.useRef(false)
  React.useEffect(() => {
    // Only settle discovery on a successful response; an errored bootstrap
    // stays eligible for the retry/reconnect refetch.
    if (discoveryHandled.current || currentImportPending || currentImportError)
      return
    if (!currentImport) return
    discoveryHandled.current = true

    const userId = currentImport.userId
    userIdRef.current = userId
    // Persist the session dismissals unconditionally so a dismissal that
    // landed while this request was in flight (userId still unknown) is not
    // lost. Persisted entries are read during render above.
    writeDismissed(userId, dismissedIdsRef.current)

    // Fold in acks recorded before discovery resolved (a locally started
    // import can finish first), and persist on every successful discovery so
    // those in-memory acks survive a reload.
    const stored = readAckStore(userId)
    const firstVisit = stored === null
    const store = mergeAckStores(stored ?? emptyAckStore(), ackStoreRef.current)
    ackStoreRef.current = store
    // Writing here (even when the window is empty) marks this browser as
    // initialized, so a completion that lands before the next load is replayed
    // then instead of being mistaken for a first visit.
    writeAckStore(userId, store)

    // Announce every outcome the browser has not acknowledged, oldest first
    // so the newest toast ends up on top. This deliberately does not depend on
    // the newest batch: a failure that landed while a newer import was
    // running must still be surfaced.
    const pending = [...currentImport.terminals]
      .filter((terminal) => !isAcknowledged(store, terminal))
      .sort(
        (a, b) =>
          a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)
      )

    if (firstVisit) {
      // A fresh browser must not replay history as if it just happened. Only
      // the newest outcome overall can still be news; surface it when it is a
      // failure (it may need user action), and silently acknowledge the rest.
      const latest = pending.at(-1)
      for (const terminal of pending) {
        if (terminal.id === latest?.id && terminal.status === "failed") {
          announceTerminalBatch(terminal, queryClient, ackStoreRef, userId)
        } else {
          ackStoreRef.current = withAcknowledged(ackStoreRef.current, terminal)
        }
      }
      writeAckStore(userId, ackStoreRef.current)
      return
    }

    for (const terminal of pending) {
      announceTerminalBatch(terminal, queryClient, ackStoreRef, userId)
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
    const map = new Map<string, ImportBatchState | null>()
    observedIds.forEach((batchId, index) => {
      map.set(batchId, observedQueries[index]?.data ?? null)
    })
    return map
  }, [observedIds, observedQueries])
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
          userIdRef.current
        )
        // A local batch is currently shown/known, so the discovered batch's
        // terminal card must not pop back after the local pill is dismissed.
        // The toast above still fires.
        if (
          observed.id === discoveredActiveId &&
          manualBatchId !== null &&
          manualBatchId !== observed.id
        ) {
          dismissBatches([observed.id])
        }
      }
      prevStatuses.current[observed.id] = observed.status
    }
  }, [
    batchById,
    discoveredActiveId,
    dismissBatches,
    manualBatchId,
    observedIds,
    queryClient,
  ])

  const startPolling = React.useCallback((batchId: string) => {
    setManualBatchId(batchId)
    setObservedManualIds((prev) => {
      if (prev.has(batchId)) return prev
      const next = new Set(prev)
      next.add(batchId)
      return next
    })
  }, [])

  const clearActive = React.useCallback(() => {
    // Hide exactly the batch being dismissed. A tab-wide flag would also hide
    // a different discovered import that is still running.
    const toDismiss = [activeBatchId]
    // If discovery already saw the discovered batch finish while a local batch
    // owned the pill, do not resurrect its terminal card. If it finishes later,
    // the terminal effect below dismisses it then.
    if (manualBatchId !== null && discoveredActiveId !== null) {
      const discovered = batchById.get(discoveredActiveId)
      if (discovered && isTerminalImportStatus(discovered.status)) {
        toDismiss.push(discoveredActiveId)
      }
    }
    dismissBatches(toDismiss)
  }, [
    activeBatchId,
    batchById,
    discoveredActiveId,
    dismissBatches,
    manualBatchId,
  ])

  const value = React.useMemo(
    () => ({ activeBatchId, batch: batch ?? null, startPolling, clearActive }),
    [activeBatchId, batch, startPolling, clearActive]
  )

  return (
    <ActiveImportContext.Provider value={value}>
      {children}
    </ActiveImportContext.Provider>
  )
}

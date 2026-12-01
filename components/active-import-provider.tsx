"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "@/lib/api-fetch"

export interface ImportBatchState {
  id: string
  fileName: string
  status: "parsing" | "importing" | "labeling" | "completed" | "failed"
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
 * Keyed by batch id rather than a single slot: discovery announces every
 * unacknowledged outcome in the server window, and acknowledging an older
 * batch later must not overwrite a newer batch's marker (which would replay
 * the newer toast on the next load). The value keeps status + updatedAt so a
 * re-pointed batch (label deletion flips it back to `labeling`) announces its
 * next completion again.
 */
const ACK_KEY_PREFIX = "geldlage.import.acknowledged"
const MAX_TRACKED_BATCHES = 25

interface AckStore {
  batches: Record<string, string>
}

function emptyAckStore(): AckStore {
  return { batches: {} }
}

function ackStorageKey(userId: number): string {
  return `${ACK_KEY_PREFIX}.${userId}`
}

function markerFor(batch: ImportBatchState): string {
  return `${batch.status}:${batch.updatedAt}`
}

function isAcknowledged(store: AckStore, batch: ImportBatchState): boolean {
  return store.batches[batch.id] === markerFor(batch)
}

/** Keep the most recently inserted markers up to MAX_TRACKED_BATCHES. */
function trimBatches(batches: Record<string, string>): AckStore {
  const ids = Object.keys(batches)
  if (ids.length <= MAX_TRACKED_BATCHES) return { batches }
  const kept: Record<string, string> = {}
  for (const id of ids.slice(ids.length - MAX_TRACKED_BATCHES)) {
    kept[id] = batches[id]
  }
  return { batches: kept }
}

function withAcknowledged(store: AckStore, batch: ImportBatchState): AckStore {
  return trimBatches({
    ...store.batches,
    [batch.id]: markerFor(batch),
  })
}

function mergeAckStores(base: AckStore, overlay: AckStore): AckStore {
  return { batches: { ...base.batches, ...overlay.batches } }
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
    // Older versions stored an `initialized` flag; ignoring it is harmless
    // now that every unacknowledged outcome is announced.
    return { batches }
  } catch {
    return null
  }
}

function readAckStore(userId: number): AckStore {
  try {
    return (
      parseAckStore(localStorage.getItem(ackStorageKey(userId))) ??
      emptyAckStore()
    )
  } catch {
    // Private-mode / storage-restricted browsers rely on the in-memory store.
    return emptyAckStore()
  }
}

/**
 * Read-merge-write: another tab may have acknowledged a batch since this
 * tab's last read, and overwriting would make it replay on the next load.
 */
function writeAckStore(userId: number, store: AckStore) {
  try {
    const stored = parseAckStore(localStorage.getItem(ackStorageKey(userId)))
    const merged = trimBatches(
      (stored ? mergeAckStores(stored, store) : store).batches
    )
    localStorage.setItem(ackStorageKey(userId), JSON.stringify(merged))
  } catch {
    // Best-effort: the in-memory store still dedupes within this tab.
  }
}

function announceTerminalBatch(
  batch: ImportBatchState,
  queryClient: QueryClient,
  ackStoreRef: { current: AckStore },
  userId: number | null
) {
  // Discovery and the live poll can surface the same terminal transition in
  // either order; the first one announces it, the second stays quiet.
  if (isAcknowledged(ackStoreRef.current, batch)) return
  if (batch.status === "completed") {
    toast.success("Import abgeschlossen", {
      description: `${batch.rowsImported} neu, ${batch.rowsDuplicate} Duplikate${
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
      description: batch.error ?? batch.fileName,
    })
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
  }
  const next = withAcknowledged(ackStoreRef.current, batch)
  ackStoreRef.current = next
  if (userId !== null) writeAckStore(userId, next)
}

/**
 * Tracks the most recent import batch: discovers the newest active batch on a
 * full page load (so a reload or a freshly opened tab resumes progress),
 * announces every recent terminal outcome the browser has not acknowledged
 * yet, polls /api/imports/[id] every second while non-terminal, invalidates
 * analytics queries on completion, and keeps the last terminal state visible
 * until dismissed.
 */
export function ActiveImportProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const [manualBatchId, setManualBatchId] = React.useState<string | null>(null)
  const [dismissedBatchIds, setDismissedBatchIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const queryClient = useQueryClient()
  const ackStoreRef = React.useRef<AckStore>(emptyAckStore())
  const userIdRef = React.useRef<number | null>(null)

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

  const discoveredActiveId = currentImport?.active?.id ?? null
  const activeBatchId =
    manualBatchId ??
    (discoveredActiveId !== null && !dismissedBatchIds.has(discoveredActiveId)
      ? discoveredActiveId
      : null)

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

    // Fold in acks recorded before discovery resolved (a locally started
    // import can finish first), and persist on every successful discovery so
    // those in-memory acks survive a reload.
    const store = mergeAckStores(readAckStore(userId), ackStoreRef.current)
    ackStoreRef.current = store
    writeAckStore(userId, store)

    // Announce every outcome the browser has not acknowledged, oldest first
    // so the newest toast ends up on top. This deliberately does not depend on
    // the newest batch: a failure that landed while a newer import was
    // running must still be surfaced.
    const pending = currentImport.terminals
      .filter((terminal) => !isAcknowledged(store, terminal))
      .sort(
        (a, b) =>
          a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)
      )
    for (const terminal of pending) {
      announceTerminalBatch(terminal, queryClient, ackStoreRef, userId)
    }
  }, [currentImport, currentImportPending, currentImportError, queryClient])

  const { data: batch } = useQuery<ImportBatchState | null>({
    queryKey: ["import", activeBatchId],
    enabled: activeBatchId !== null,
    // Show the discovery payload immediately; the query still refetches.
    placeholderData: () => {
      const active = currentImport?.active
      return active && active.id === activeBatchId ? active : undefined
    },
    queryFn: async () => {
      const res = await apiFetch(`/api/imports/${activeBatchId}`)
      if (!res.ok) return null
      return (await res.json()) as ImportBatchState
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === "completed" || status === "failed" ? false : 1000
    },
  })

  const prevStatus = React.useRef<{ id: string; status: string } | null>(null)
  React.useEffect(() => {
    if (!batch) return
    const previous = prevStatus.current
    const changed =
      !previous || previous.id !== batch.id || previous.status !== batch.status
    if (
      changed &&
      (batch.status === "completed" || batch.status === "failed")
    ) {
      announceTerminalBatch(batch, queryClient, ackStoreRef, userIdRef.current)
    }
    prevStatus.current = { id: batch.id, status: batch.status }
  }, [batch, queryClient])

  const startPolling = React.useCallback((batchId: string) => {
    setManualBatchId(batchId)
  }, [])

  const clearActive = React.useCallback(() => {
    // Hide exactly the batch being dismissed. A tab-wide flag would also hide
    // a different discovered import that is still running.
    if (activeBatchId !== null) {
      setDismissedBatchIds((prev) => {
        if (prev.has(activeBatchId)) return prev
        const next = new Set(prev)
        next.add(activeBatchId)
        return next
      })
    }
    setManualBatchId(null)
  }, [activeBatchId])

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

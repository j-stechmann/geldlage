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
  active: ImportBatchState | null
  latestTerminal: ImportBatchState | null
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
 * Last terminal outcome this browser has already announced. The batch id is
 * part of the value so a new batch with the same status still toasts; the
 * timestamp lets a re-completed batch (label deletion re-points it to
 * `labeling`) announce its next completion.
 */
const ACKNOWLEDGED_STORAGE_KEY = "geldlage.import.acknowledged"
let memoryAcknowledged: string | null = null

function readAcknowledged(): string | null {
  try {
    return localStorage.getItem(ACKNOWLEDGED_STORAGE_KEY)
  } catch {
    // Private-mode / storage-restricted browsers keep the marker in memory.
    return memoryAcknowledged
  }
}

function writeAcknowledged(value: string) {
  memoryAcknowledged = value
  try {
    localStorage.setItem(ACKNOWLEDGED_STORAGE_KEY, value)
  } catch {
    // Best-effort: the in-memory fallback still dedupes within this tab.
  }
}

function terminalMarker(batch: ImportBatchState): string {
  return `${batch.id}:${batch.status}:${batch.updatedAt}`
}

function announceTerminalBatch(
  batch: ImportBatchState,
  queryClient: QueryClient
) {
  const marker = terminalMarker(batch)
  // Discovery and the live poll can surface the same terminal transition in
  // either order; the first one announces it, the second stays quiet.
  if (readAcknowledged() === marker) return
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
  writeAcknowledged(marker)
}

/**
 * Tracks the most recent import batch: discovers the newest active batch on a
 * full page load (so a reload or a freshly opened tab resumes progress),
 * replays a terminal outcome the browser has not acknowledged yet, polls
 * /api/imports/[id] every second while non-terminal, invalidates analytics
 * queries on completion, and keeps the last terminal state visible until
 * dismissed.
 */
export function ActiveImportProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const [manualBatchId, setManualBatchId] = React.useState<string | null>(null)
  const [discoveryDismissed, setDiscoveryDismissed] = React.useState(false)
  const queryClient = useQueryClient()

  const { data: currentImport, isPending: currentImportPending } =
    useQuery<CurrentImportResponse | null>({
      queryKey: ["import-current"],
      queryFn: async () => {
        const res = await apiFetch("/api/imports/current")
        if (!res.ok) return null
        return (await res.json()) as CurrentImportResponse
      },
      staleTime: Infinity,
      retry: false,
      refetchOnReconnect: false,
    })

  const discoveredActiveId = currentImport?.active?.id ?? null
  const activeBatchId =
    manualBatchId ?? (discoveryDismissed ? null : discoveredActiveId)

  const discoveryHandled = React.useRef(false)
  React.useEffect(() => {
    if (discoveryHandled.current || currentImportPending) return
    discoveryHandled.current = true

    // Seed the marker on the first visit in this browser so an old terminal
    // batch is not replayed as if it just happened. Failures are still shown
    // once on that first run; a success is silently acknowledged.
    const previous = readAcknowledged()
    const firstRun = previous === null
    if (firstRun) writeAcknowledged("initialized")

    const terminal = currentImport?.latestTerminal ?? null
    // A batch started in this tab owns the feedback flow; don't replay an
    // older discovery snapshot over it.
    if (terminal && manualBatchId === null) {
      const marker = terminalMarker(terminal)
      if (marker !== previous) {
        if (terminal.status === "failed" || !firstRun) {
          announceTerminalBatch(terminal, queryClient)
        } else {
          writeAcknowledged(marker)
        }
      }
    }
  }, [currentImport, currentImportPending, manualBatchId, queryClient])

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
      announceTerminalBatch(batch, queryClient)
    }
    prevStatus.current = { id: batch.id, status: batch.status }
  }, [batch, queryClient])

  const startPolling = React.useCallback((batchId: string) => {
    setManualBatchId(batchId)
    setDiscoveryDismissed(false)
  }, [])

  const clearActive = React.useCallback(() => {
    setManualBatchId(null)
    // A dismissed batch must not be resurrected by the discovery payload.
    setDiscoveryDismissed(true)
  }, [])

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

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
  missingCategorySummary,
} from "@/lib/import/format"
import {
  importPollInterval,
  isPollableImportStatus,
  isTerminalImportStatus,
} from "@/lib/import/status"
import {
  emptyAckStore,
  isAcknowledged,
  isDismissedByEntry,
  markerStatus,
  markerTime,
  mergeAckStores,
  readAckStore,
  readDismissed,
  removeAcknowledged,
  removeDismissed,
  withAcknowledged,
  writeAckStore,
  writeDismissed,
  type AckStore,
  type DismissedEntry,
} from "@/lib/import/browser-store"
import type {
  ImportBatchRow,
  ImportBootstrapResponse,
} from "@/lib/contracts/imports"

interface ActiveImportContextValue {
  activeBatchId: string | null
  batch: ImportBatchRow | null
  /** The visible completed row is a label/rule re-run, not a fresh import. */
  batchRecompleted: boolean
  /**
   * A terminal transition this tab did not toast because another tab had
   * already acknowledged it. The pill announces it through its live region
   * when (and only when) that exact outcome is the visible card, so a
   * screen-reader user in a second tab does not miss a state change that a
   * sighted user sees.
   */
  terminalAnnouncements: ReadonlySet<string>
  /** Provider-level dedupe so a pill remount does not repeat an announcement. */
  hasAnnouncedTerminal: (batchId: string, marker: string) => boolean
  markAnnouncedTerminal: (batchId: string, marker: string) => void
  startPolling: (batchId: string) => void
  /**
   * Show a known active row. Pass the row when it is already available (the
   * imports history) so the pill renders immediately and a dismissal records
   * the run's real `completedAt` epoch instead of a placeholder `null`.
   */
  showBatch: (batchId: string, placeholder?: ImportBatchRow) => void
  clearActive: () => void
}

/** Maximum locally started batches kept mounted for the tab session. */
const MAX_OBSERVED_BATCHES = 25
/**
 * Explicit dismiss/show actions kept in memory for the tab session. These are
 * the override layer over the persisted stores; the cap is far above the
 * number of batches a person dismisses in one tab, but keeps the sets from
 * growing forever in a very long-lived tab. The newest action always wins.
 */
const MAX_SESSION_ACTIONS = 500

function rememberSessionAction(
  set: Set<string>,
  id: string,
  limit = MAX_SESSION_ACTIONS
) {
  set.delete(id)
  set.add(id)
  while (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

const ActiveImportContext = React.createContext<ActiveImportContextValue>({
  activeBatchId: null,
  batch: null,
  batchRecompleted: false,
  terminalAnnouncements: new Set<string>(),
  hasAnnouncedTerminal: () => false,
  markAnnouncedTerminal: () => {},
  startPolling: () => {},
  showBatch: () => {},
  clearActive: () => {},
})

export function useActiveImport() {
  return React.useContext(ActiveImportContext)
}

/** Ascending outcome order (oldest first, `id` ties broken like the server). */
function compareOutcomes(
  a: Pick<ImportBatchRow, "id" | "updatedAt">,
  b: Pick<ImportBatchRow, "id" | "updatedAt">
): number {
  // Plain string comparison, not localeCompare: the server's ISO text order
  // is bytewise and the marker/epoch comparisons use the same rule.
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1
  if (a.id !== b.id) return a.id < b.id ? -1 : 1
  return 0
}

/**
 * Drop markers this tab deliberately un-acknowledged for a delayed local 202
 * when a re-read merges a quota-frozen copy back in. Only markers at or before
 * the suppression floor are dropped; a newer marker another tab wrote still
 * wins.
 */
function dropUnacknowledged(
  store: AckStore,
  floors: Map<string, string>
): AckStore {
  if (floors.size === 0) return store
  let batches: Record<string, string> | null = null
  let ackedAt: Record<string, number> | null = null
  for (const [id, floor] of floors) {
    const marker = store.batches[id]
    if (marker === undefined || markerTime(marker) > floor) continue
    batches ??= { ...store.batches }
    ackedAt ??= { ...store.ackedAt }
    delete batches[id]
    delete ackedAt[id]
  }
  return batches === null
    ? store
    : { ...store, batches, ackedAt: ackedAt ?? store.ackedAt }
}

function announceTerminalBatch(
  batch: ImportBatchRow,
  queryClient: QueryClient,
  ackStoreRef: { current: AckStore },
  newestOutcomeRef: {
    current: Pick<ImportBatchRow, "id" | "updatedAt"> | null
  },
  storageId: string | null,
  recompleted = false,
  locallyUnacknowledged?: Map<string, string>,
  onAlreadyAcknowledged?: (batch: ImportBatchRow) => void,
  selfAnnounced?: Set<string>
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
  if (locallyUnacknowledged) {
    // The re-read above may have merged a quota-frozen copy that still holds
    // the marker this tab dropped for its own delayed upload.
    ackStoreRef.current = dropUnacknowledged(
      ackStoreRef.current,
      locallyUnacknowledged
    )
  }
  // Track the newest terminal outcome this tab has observed, even one that is
  // already acknowledged: a first visit compares against it so a live
  // completion that predates the bootstrap response still supersedes an older
  // server failure.
  const seen = newestOutcomeRef.current
  if (!seen || compareOutcomes(batch, seen) >= 0) {
    newestOutcomeRef.current = { id: batch.id, updatedAt: batch.updatedAt }
  }
  // Acknowledgment is per browser across tabs, but cache invalidation is per
  // tab's QueryClient. Even when another tab already announced this terminal
  // transition, this tab still holds pre-completion caches and must refresh
  // them; only the duplicate toast is suppressed below.
  if (batch.status === "completed") {
    void queryClient.invalidateQueries({ queryKey: ["analytics"] })
    void queryClient.invalidateQueries({ queryKey: ["transactions"] })
    void queryClient.invalidateQueries({ queryKey: ["categories"] })
    void queryClient.invalidateQueries({ queryKey: ["labels"] })
    void queryClient.invalidateQueries({ queryKey: ["prediction"] })
    // The imports history row (and its "Fortschritt anzeigen" control) must
    // switch to the terminal state with the pill/toast, not up to one 5 s poll
    // later; otherwise a stale active row can offer a bogus restore.
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
  } else if (batch.status === "failed") {
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
  }
  // A terminal outcome replayed by the bootstrap after the page was closed
  // has no live prior row to compare, but a previous completed marker for the
  // same batch proves this is a label/rule re-run, not a fresh import.
  const previousMarker = ackStoreRef.current.batches[batch.id]
  const rerun =
    batch.status === "completed" &&
    (recompleted ||
      (previousMarker !== undefined &&
        markerStatus(previousMarker) === "completed" &&
        previousMarker !== `${batch.status}:${batch.updatedAt}`))
  const markerKey = `${batch.id}:${batch.status}:${batch.updatedAt}`
  if (isAcknowledged(ackStoreRef.current, batch)) {
    // A toast this tab already showed is not a cross-tab duplicate: the live
    // region must stay silent. Only an ack we never announced here gets the
    // accessible terminal fallback (the visible card otherwise changes
    // silently for a screen-reader user).
    if (!selfAnnounced?.has(markerKey)) onAlreadyAcknowledged?.(batch)
    return
  }
  // An outcome older than a minute carries its age whether it came from the
  // bootstrap or a poll that resumed after the tab was backgrounded.
  const age = importOutcomeAge(batch.updatedAt)
  const ageSuffix = age ? ` · ${age}` : ""
  const missingSummary = missingCategorySummary(batch)
  const missingSuffix = missingSummary ? ` · ${missingSummary}` : ""
  if (batch.status === "completed") {
    // A completion with unlabeled rows is not an unqualified success: the
    // same toast must not be green when the missing summary says rows still
    // need a category.
    const notify = missingSummary ? toast.warning : toast.success
    if (rerun) {
      // Label deletion / rule apply re-runs the labeler; no rows were
      // imported, so the original import counts would be misleading.
      notify("Kategorisierung abgeschlossen", {
        description: `${batch.fileName} · Kategorien erneut ermittelt${missingSuffix}${ageSuffix}`,
      })
    } else {
      notify("Import abgeschlossen", {
        description: `${batch.rowsImported} neu, ${duplicateLabel(
          batch.rowsDuplicate
        )}${
          batch.rowsUpdated > 0 ? `, ${batch.rowsUpdated} aktualisiert` : ""
        } (${batch.fileName})${missingSuffix}${ageSuffix}`,
      })
    }
  }
  if (batch.status === "failed") {
    toast.error("Import fehlgeschlagen", {
      description: `${batch.fileName}: ${importErrorText(batch.error)}${missingSuffix}${ageSuffix}`,
    })
  }
  const next = withAcknowledged(ackStoreRef.current, batch)
  ackStoreRef.current = next
  if (storageId !== null) writeAckStore(storageId, next)
  locallyUnacknowledged?.delete(batch.id)
  if (selfAnnounced) rememberSessionAction(selfAnnounced, markerKey)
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
    refetchInterval: (query: {
      state: {
        data?: ImportBatchRow | null
        fetchFailureCount: number
      }
    }) => {
      if (query.state.data === null) return false
      return importPollInterval(
        query.state.data?.status,
        query.state.fetchFailureCount
      )
    },
  }
}

/**
 * Tracks the most recent import batch: discovers the newest active batch on a
 * full page load (so a reload or a freshly opened tab resumes progress),
 * announces recent terminal outcomes the browser has not acknowledged yet
 * (on a first visit, only the newest actionable outcome), polls /api/imports/[id]
 * every second while non-terminal, invalidates analytics queries on completion,
 * and keeps the last terminal state visible until dismissed.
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
  /**
   * Synchronous mirror of `observedManualIds`. A locally started upload's 202
   * can call `startPolling` just before the bootstrap render sees the state
   * update; discovery must still treat that batch as live news rather than
   * silently acknowledging its terminal snapshot.
   */
  const observedManualIdsRef = React.useRef<Set<string>>(new Set())
  /** Known rows supplied by a history restore, used as query placeholders. */
  const [manualPlaceholders, setManualPlaceholders] = React.useState<
    ReadonlyMap<string, ImportBatchRow>
  >(() => new Map())
  const [dismissedBatchIds, setDismissedBatchIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const dismissedRef = React.useRef<Set<string>>(new Set())
  /**
   * Explicit re-shows for this tab session. A persisted dismissal that cannot
   * be removed (both storages readable-but-unwritable) must not defeat the
   * history row's "Fortschritt anzeigen"; the in-memory show wins for the
   * session, exactly like an in-memory dismissal does. The rendered copy is
   * state; the ref is the mutation source in the handlers.
   */
  const [shownBatchIds, setShownBatchIds] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const shownBatchIdsRef = React.useRef<Set<string>>(new Set())
  /** Active dismissals recorded before discovery resolved their namespace. */
  const pendingDismissalsRef = React.useRef<
    Array<{ entry: DismissedEntry; at: number }>
  >([])
  /** Un-dismissals recorded before discovery, with their user-action time. */
  const pendingShownRef = React.useRef<Map<string, number>>(new Map())
  const queryClient = useQueryClient()
  const ackStoreRef = React.useRef<AckStore>(emptyAckStore())
  /**
   * Terminal outcomes the first-visit bootstrap acknowledged silently. If the
   * upload's 202 arrives later and starts polling one of them, that is live
   * news for this tab, not history: drop the marker so the query announces.
   */
  const firstVisitSuppressedIdsRef = React.useRef<Map<string, string>>(
    new Map()
  )
  /**
   * Suppression-floor timestamps for local uploads whose stale persisted ack
   * this tab dropped for a delayed 202. Every later merge re-reads storage, so
   * the floor keeps a quota-frozen copy from merging that marker back and
   * swallowing the toast; a genuinely newer marker wins and stays.
   */
  const locallyUnacknowledgedRef = React.useRef<Map<string, string>>(new Map())
  /** Newest terminal outcome observed in this tab (acked or not). */
  const newestOutcomeRef = React.useRef<Pick<
    ImportBatchRow,
    "id" | "updatedAt"
  > | null>(null)
  const storageIdRef = React.useRef<string | null>(null)
  /** Previous completion epoch per observed batch, to spot a re-run. */
  const prevCompletedAtRef = React.useRef<Map<string, string | null>>(new Map())
  const [recompletedBatchIds, setRecompletedBatchIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const [terminalAnnouncements, setTerminalAnnouncements] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  /** Terminal transitions this tab toasted; the live region must not repeat them. */
  const selfAnnouncedRef = React.useRef<Set<string>>(new Set())
  /** Terminal announcements already written to the pill (survives a remount). */
  const terminalAnnouncedRef = React.useRef<Set<string>>(new Set())
  const noteAcknowledgedTerminal = React.useCallback(
    (terminal: ImportBatchRow) => {
      const key = `${terminal.id}:${terminal.status}:${terminal.updatedAt}`
      setTerminalAnnouncements((prev) => {
        if (prev.has(key)) return prev
        // Multiple batches can finish cross-tab while none is the visible
        // pill; keep each pending key instead of only the latest, bounded like
        // the other session-only sets.
        const next = new Set(prev)
        rememberSessionAction(next, key)
        return next
      })
    },
    []
  )
  const hasAnnouncedTerminal = React.useCallback(
    (batchId: string, marker: string) =>
      terminalAnnouncedRef.current.has(`${batchId}:${marker}`),
    []
  )
  const markAnnouncedTerminal = React.useCallback(
    (batchId: string, marker: string) => {
      rememberSessionAction(
        terminalAnnouncedRef.current,
        `${batchId}:${marker}`
      )
    },
    []
  )
  /**
   * Re-read the persisted stores when another tab changes them. The provider
   * reads dismissals during render, so without this an untouched, already
   * terminal pill (whose 1 Hz query returns structurally identical data and
   * therefore does not re-render) would keep ignoring a cross-tab dismissal or
   * "Fortschritt anzeigen" until some unrelated state change.
   */
  const [, refreshPersistedImportState] = React.useReducer(
    (generation: number) => generation + 1,
    0
  )
  React.useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      // `clear()` reports a null key; every import store shares this prefix.
      if (event.key === null || event.key.startsWith("geldlage.import.")) {
        refreshPersistedImportState()
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const dismissBatches = React.useCallback(
    (items: Array<ImportBatchRow | string | null>) => {
      const added: DismissedEntry[] = []
      const dismissedAt = Date.now()
      let changed = false
      let shownChanged = false
      for (const item of items) {
        if (item === null) continue
        const id = typeof item === "string" ? item : item.id
        if (dismissedRef.current.has(id)) continue
        rememberSessionAction(dismissedRef.current, id)
        // The latest action wins: a dismissal after a queued re-show must not
        // be undone by the discovery flush.
        if (shownBatchIdsRef.current.delete(id)) shownChanged = true
        pendingShownRef.current.delete(id)
        changed = true
        if (typeof item === "string") {
          // Dismissed before its data arrived: a first run has no completion
          // epoch yet, so hide it if it is still active after a reload.
          added.push({ id, completedAt: null })
        } else if (isPollableImportStatus(item.status)) {
          added.push({ id, completedAt: item.completedAt ?? null })
        }
        // Terminal and unknown-status hints are session-only: neither is
        // restored as active, and a later re-point must show the new run.
      }
      if (!changed) return
      setDismissedBatchIds(new Set(dismissedRef.current))
      if (shownChanged) setShownBatchIds(new Set(shownBatchIdsRef.current))
      if (added.length === 0) return
      const storageId = storageIdRef.current
      if (storageId !== null) {
        writeDismissed(storageId, added, dismissedAt)
      } else {
        pendingDismissalsRef.current.push(
          ...added.map((entry) => ({ entry, at: dismissedAt }))
        )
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
      for (const pending of pendingDismissalsRef.current) {
        writeDismissed(storageId, [pending.entry], pending.at)
      }
      pendingDismissalsRef.current = []
    }
    if (pendingShownRef.current.size > 0) {
      for (const [id, shownAt] of pendingShownRef.current) {
        removeDismissed(storageId, id, shownAt)
      }
      pendingShownRef.current.clear()
    }

    // Fold in acks recorded before discovery resolved (a locally started
    // import can finish first), and persist on every successful discovery so
    // those in-memory acks survive a reload.
    const stored = readAckStore(storageId)
    const firstVisit = stored === null
    let store = dropUnacknowledged(
      mergeAckStores(stored ?? emptyAckStore(), ackStoreRef.current),
      locallyUnacknowledgedRef.current
    )
    // Touch every outcome the server still returns. Trim order is
    // acknowledgment recency, so without this a currently returned older
    // outcome could be evicted by 25 markers for batches that have since been
    // re-pointed and are no longer surfaced (and would replay on every load).
    for (const outcome of currentImport.recentOutcomes) {
      if (
        store.batches[outcome.id] === `${outcome.status}:${outcome.updatedAt}`
      ) {
        store = withAcknowledged(store, outcome, Date.now())
      }
    }
    ackStoreRef.current = store
    // Writing here (even when the window is empty) marks this browser as
    // initialized, so a completion that lands before the next load is replayed
    // then instead of being mistaken for a first visit.
    writeAckStore(storageId, store)

    // Announce every outcome the browser has not acknowledged, oldest first
    // so the newest toast ends up on top. This deliberately does not depend on
    // the newest batch: a failure that landed while a newer import was
    // running must still be surfaced.
    const allOutcomes = [...currentImport.recentOutcomes].sort(compareOutcomes)
    const pending = allOutcomes.filter(
      (terminal) => !isAcknowledged(store, terminal)
    )

    if (firstVisit) {
      // A fresh browser must not replay history as if it just happened. Only
      // the newest outcome overall can still be news when it is actionable:
      // a failure, or a completion whose missing-category summary says rows
      // still need a category (that toast is a warning, not stale success).
      // Everything else is silently acknowledged.
      // "Overall" includes an outcome this tab observed live before the
      // bootstrap resolved: a completion acked in-memory may be newer than the
      // bootstrap snapshot and still supersedes an older server failure.
      //
      // A batch this tab is actively observing (a local upload in flight when
      // the bootstrap was sent, or the discovered active row) is live news,
      // not history: the first-visit suppression must never swallow its
      // completion/failure. Otherwise the later poll sees an ack marker and
      // the user only gets the terminal card, not the toast.
      const liveObservedIds = new Set(observedManualIds)
      // The ref may already contain an upload whose startPolling state update
      // has not rendered into this effect yet.
      for (const id of observedManualIdsRef.current) liveObservedIds.add(id)
      if (currentImport.active !== null) {
        liveObservedIds.add(currentImport.active.id)
      }
      const latest = allOutcomes.at(-1)
      const latestIsActionable =
        latest !== undefined &&
        (latest.status === "failed" || missingCategorySummary(latest) !== "")
      const newestSeen = newestOutcomeRef.current
      const latestSuperseded =
        latest !== undefined &&
        newestSeen !== null &&
        compareOutcomes(newestSeen, latest) >= 0
      for (const terminal of pending) {
        if (
          liveObservedIds.has(terminal.id) ||
          (!latestSuperseded &&
            terminal.id === latest?.id &&
            latestIsActionable)
        ) {
          announceTerminalBatch(
            terminal,
            queryClient,
            ackStoreRef,
            newestOutcomeRef,
            storageId,
            false,
            locallyUnacknowledgedRef.current,
            noteAcknowledgedTerminal,
            selfAnnouncedRef.current
          )
        } else {
          ackStoreRef.current = withAcknowledged(ackStoreRef.current, terminal)
          locallyUnacknowledgedRef.current.delete(terminal.id)
          firstVisitSuppressedIdsRef.current.set(
            terminal.id,
            terminal.updatedAt
          )
        }
      }
      writeAckStore(storageId, ackStoreRef.current)
      return
    }

    for (const terminal of pending) {
      announceTerminalBatch(
        terminal,
        queryClient,
        ackStoreRef,
        newestOutcomeRef,
        storageId,
        false,
        locallyUnacknowledgedRef.current,
        noteAcknowledgedTerminal,
        selfAnnouncedRef.current
      )
    }
  }, [
    currentImport,
    currentImportPending,
    currentImportError,
    noteAcknowledgedTerminal,
    observedManualIds,
    queryClient,
  ])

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
          : manualPlaceholders.get(batchId)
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
  // A dismissal is per identity, not per tab: another tab's persisted entry
  // hides a locally started batch too. Prefer the live row's epoch over the
  // bootstrap snapshot so a dismissal for an older run does not hide a newer
  // one (and a newer dismissal is not missed while this tab still holds the
  // stale snapshot).
  const manualQuery =
    manualBatchId === null ? undefined : queryById.get(manualBatchId)
  const manualBatch =
    manualBatchId === null ? null : (batchById.get(manualBatchId) ?? null)
  const manualDismissed =
    manualBatchId !== null &&
    !shownBatchIds.has(manualBatchId) &&
    (dismissedBatchIds.has(manualBatchId) ||
      (manualBatch !== null
        ? isDismissedByEntry(persistedDismissals, manualBatch)
        : // While the row is still loading, a persisted entry for this id
          // (typically a cross-tab dismissal) must hide it too.
          persistedDismissals.some((entry) => entry.id === manualBatchId)))

  const liveDiscovered =
    discoveredActiveId === null
      ? null
      : (batchById.get(discoveredActiveId) ?? discoveredActive)
  const discoveredQuery =
    discoveredActiveId === null ? undefined : queryById.get(discoveredActiveId)
  // A vanished discovered row (404) must not leave an invisible active pill
  // (and a permanently raised toast offset) behind.
  const discoveredUnavailable =
    discoveredQuery !== undefined && discoveredQuery.data === null
  const discoveredDismissed =
    liveDiscovered !== null &&
    !shownBatchIds.has(liveDiscovered.id) &&
    (dismissedBatchIds.has(liveDiscovered.id) ||
      isDismissedByEntry(persistedDismissals, liveDiscovered))
  const visibleDiscoveredId =
    discoveredDismissed || discoveredUnavailable ? null : discoveredActiveId

  // A locally started batch whose query settled to 404 (vanished row) must
  // not shadow the discovered batch with an empty pill. A first-fetch error is
  // different: keep the user's just-started loading pill (and its 1 Hz retry)
  // instead of silently handing the UI to another batch. A background refetch
  // error keeps the last good row.
  const manualUnavailable =
    manualQuery !== undefined && manualQuery.data === null
  const visibleManualId =
    manualDismissed || manualUnavailable ? null : manualBatchId

  const activeBatchId = visibleManualId ?? visibleDiscoveredId
  const batch =
    visibleManualId !== null
      ? (batchById.get(visibleManualId) ?? null)
      : visibleDiscoveredId !== null
        ? // The bootstrap row is the placeholder for the [id] query; a failed
          // *first* fetch leaves `data` empty, so fall back to it instead of
          // blanking the pill/card (a 404 is handled by visibleDiscoveredId).
          liveDiscovered
        : null

  /**
   * Last announced transition per batch. The marker includes `updatedAt`, not
   * just status: a re-pointed batch can leave and re-enter `completed` before
   * the next poll observes `labeling`, and a status-only check would swallow
   * that newer completion (the ack store is already marker-keyed for this).
   */
  const prevMarkers = React.useRef<Record<string, string>>({})
  React.useEffect(() => {
    for (const batchId of observedIds) {
      const observed = batchById.get(batchId)
      if (!observed) continue
      const marker = `${observed.status}:${observed.updatedAt}`
      const previous = prevMarkers.current[observed.id]
      const previousCompletedAt = prevCompletedAtRef.current.get(observed.id)
      const recompleted =
        previousCompletedAt !== undefined &&
        previousCompletedAt !== null &&
        observed.completedAt !== null &&
        observed.completedAt !== previousCompletedAt
      if (previous !== marker && isTerminalImportStatus(observed.status)) {
        if (recompleted) {
          setRecompletedBatchIds((prev) => {
            // observedIds can hold the 25 manual batches plus the discovered
            // one, so the re-run flags must be able to cover that same set.
            if (
              prev.has(observed.id) &&
              prev.size <= MAX_OBSERVED_BATCHES + 1
            ) {
              return prev
            }
            const next = new Set(prev)
            rememberSessionAction(next, observed.id, MAX_OBSERVED_BATCHES + 1)
            return next
          })
        }
        announceTerminalBatch(
          observed,
          queryClient,
          ackStoreRef,
          newestOutcomeRef,
          storageIdRef.current,
          recompleted,
          locallyUnacknowledgedRef.current,
          noteAcknowledgedTerminal,
          selfAnnouncedRef.current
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
      prevMarkers.current[observed.id] = marker
      prevCompletedAtRef.current.set(observed.id, observed.completedAt)
    }
    // Drop markers for ids no longer observed so the map cannot grow for the
    // lifetime of the tab.
    const observedSet = new Set(observedIds)
    for (const id of Object.keys(prevMarkers.current)) {
      if (!observedSet.has(id)) {
        delete prevMarkers.current[id]
        prevCompletedAtRef.current.delete(id)
      }
    }
  }, [
    batchById,
    discoveredActiveId,
    dismissBatches,
    noteAcknowledgedTerminal,
    observedIds,
    queryClient,
    visibleManualId,
  ])

  const startPolling = React.useCallback((batchId: string) => {
    // A local upload's 202 can arrive after the first-visit bootstrap already
    // silently acknowledged the batch as history. The user started it in this
    // tab, so let the live query announce the terminal outcome.
    const suppressedAt = firstVisitSuppressedIdsRef.current.get(batchId)
    if (suppressedAt !== undefined) {
      firstVisitSuppressedIdsRef.current.delete(batchId)
      locallyUnacknowledgedRef.current.set(batchId, suppressedAt)
      delete ackStoreRef.current.batches[batchId]
      const storageId = storageIdRef.current
      if (storageId !== null) {
        // `removeAcknowledged` returns the effective merged store (the marker
        // is logically gone even if a quota-frozen copy kept it), so merging
        // that back must not re-read the stale copy.
        const stored = removeAcknowledged(storageId, batchId, suppressedAt)
        if (stored) {
          ackStoreRef.current = mergeAckStores(ackStoreRef.current, stored)
        }
      }
    }
    setManualBatchId(batchId)
    const next = new Set(observedManualIdsRef.current)
    next.delete(batchId)
    // Refresh insertion order so the currently visible id is never the
    // eviction candidate; terminal ids stop polling on their own, but the
    // query stays mounted while observed.
    next.add(batchId)
    while (next.size > MAX_OBSERVED_BATCHES) {
      const oldest = next.values().next().value
      if (oldest === undefined) break
      next.delete(oldest)
    }
    observedManualIdsRef.current = next
    setObservedManualIds(next)
  }, [])

  const showBatch = React.useCallback(
    (batchId: string, placeholder?: ImportBatchRow) => {
      dismissedRef.current.delete(batchId)
      rememberSessionAction(shownBatchIdsRef.current, batchId)
      if (placeholder) {
        setManualPlaceholders((prev) => {
          if (prev.get(batchId) === placeholder) return prev
          const next = new Map(prev)
          // Keep the newest placeholders, matching the observed-batch cap.
          next.delete(batchId)
          next.set(batchId, placeholder)
          while (next.size > MAX_OBSERVED_BATCHES) {
            const oldest = next.keys().next().value
            if (oldest === undefined) break
            next.delete(oldest)
          }
          return next
        })
        // A history row can be newer than a per-batch query that already
        // stopped polling on a terminal (or vanished) row. Placeholder data is
        // ignored once the query has data, and a terminal query will not
        // refetch on its own, so replace that stale snapshot explicitly; the
        // active placeholder then resumes the 1 Hz refetch interval.
        const cached = queryClient.getQueryData<ImportBatchRow | null>([
          "import",
          batchId,
        ])
        // Keep a live query's own (usually newer) progress. Anything else —
        // no data (including an errored first fetch), a 404, or a terminal
        // snapshot the history row has superseded — is replaced so the pill
        // renders the active row and the refetch interval can resume.
        const cachedIsLive =
          cached !== undefined &&
          cached !== null &&
          isPollableImportStatus(cached.status)
        // A live cache only wins when it is at least as new as the history
        // row; a backgrounded tab can hold a live snapshot from before a
        // re-point. A terminal snapshot only wins when it is strictly newer
        // (the history row has been superseded).
        const cachedIsNewer =
          cached !== undefined &&
          cached !== null &&
          cachedIsLive &&
          cached.updatedAt >= placeholder.updatedAt
        const cachedTerminalIsNewer =
          cached !== undefined &&
          cached !== null &&
          !cachedIsLive &&
          cached.updatedAt > placeholder.updatedAt
        if (!cachedIsNewer && !cachedTerminalIsNewer) {
          // An in-flight pre-re-point fetch must not overwrite the history
          // row after setQueryData; the active placeholder schedules the next
          // poll itself.
          void queryClient.cancelQueries({ queryKey: ["import", batchId] })
          queryClient.setQueryData(["import", batchId], placeholder)
        }
      }
      pendingDismissalsRef.current = pendingDismissalsRef.current.filter(
        (pending) => pending.entry.id !== batchId
      )
      setDismissedBatchIds(new Set(dismissedRef.current))
      setShownBatchIds(new Set(shownBatchIdsRef.current))
      const storageId = storageIdRef.current
      if (storageId !== null) {
        removeDismissed(storageId, batchId)
      } else {
        pendingShownRef.current.set(batchId, Date.now())
      }
      startPolling(batchId)
    },
    [queryClient, startPolling]
  )

  const clearActive = React.useCallback(() => {
    // Hide exactly the batch being dismissed. A tab-wide flag would also hide
    // a different discovered import that is still running. Pass a known row
    // (the live query, the discovery payload, or a history-restore placeholder)
    // so an active dismissal records the run's real completion epoch instead
    // of a `null` that would resurface a re-pointed run after a reload.
    const knownBatch =
      batch ??
      (activeBatchId === null
        ? null
        : activeBatchId === discoveredActiveId
          ? discoveredActive
          : (manualPlaceholders.get(activeBatchId) ?? null))
    const toDismiss: Array<ImportBatchRow | string | null> = [
      knownBatch ?? activeBatchId,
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
    discoveredActive,
    discoveredActiveId,
    dismissBatches,
    manualPlaceholders,
    visibleManualId,
  ])

  const batchRecompleted = batch !== null && recompletedBatchIds.has(batch.id)
  const value = React.useMemo(
    () => ({
      activeBatchId,
      batch: batch ?? null,
      batchRecompleted,
      terminalAnnouncements,
      hasAnnouncedTerminal,
      markAnnouncedTerminal,
      startPolling,
      showBatch,
      clearActive,
    }),
    [
      activeBatchId,
      batch,
      batchRecompleted,
      terminalAnnouncements,
      hasAnnouncedTerminal,
      markAnnouncedTerminal,
      startPolling,
      showBatch,
      clearActive,
    ]
  )

  return (
    <ActiveImportContext.Provider value={value}>
      {children}
    </ActiveImportContext.Provider>
  )
}

"use client"

import { useCallback, useEffect, useMemo, useRef, type FocusEvent } from "react"
import { useMinuteTick } from "@/hooks/use-minute-tick"
import { Minus, X } from "lucide-react"
import { toast } from "sonner"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useActiveImport } from "@/components/active-import-provider"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
  missingCategorySummary,
} from "@/lib/import/format"
import { importProgressPercent } from "@/lib/import/progress"
import {
  importStageLabel,
  isPollableImportStatus,
  isTerminalImportStatus,
} from "@/lib/import/status"

/**
 * Fixed bottom-center progress pill. It is deliberately viewport-fixed (the
 * root providers are outside `<main>`, whose `@container` would otherwise make
 * it a scrolling containing block), but it must stay out of the desktop agent
 * dock: `--agent-dock-width` is published by the dock and subtracted here so
 * the pill centers over the remaining page column.
 *
 * The pill also publishes its measured height as `--import-pill-height`; the
 * toast stack lifts by it and `<main>` reserves the same bottom space, so a
 * wrapped/zoomed pill neither covers the composer nor hides the last row.
 */
export function ImportProgressPill() {
  const {
    batch,
    batchRecompleted,
    activeBatchId,
    terminalAnnouncements,
    hasAnnouncedTerminal,
    markAnnouncedTerminal,
    clearActive,
  } = useActiveImport()
  const statusRef = useRef<HTMLSpanElement>(null)
  const pillNodeRef = useRef<HTMLDivElement | null>(null)
  /** Control that had focus before the keyboard user entered the pill. */
  const returnFocusRef = useRef<HTMLElement | null>(null)
  /** Whether focus was inside the pill when its subtree last rendered. */
  const hadPillFocusRef = useRef(false)
  /** The exact control that had focus; a replacement restores only if it dies. */
  const focusedNodeRef = useRef<HTMLElement | null>(null)
  /** The hydration effect's own focus() must not erase the pre-pill target. */
  const restoringFocusRef = useRef(false)
  /** The pill's own dismiss handles focus itself; unmount cleanup must not race it. */
  const dismissingRef = useRef(false)
  /** Last batch id while the pill was visible, for a cross-tab/404 unmount. */
  const lastBatchIdRef = useRef<string | null>(null)
  const currentBatchId = batch?.id ?? activeBatchId
  useEffect(() => {
    if (currentBatchId === null) return
    lastBatchIdRef.current = currentBatchId
    // A dismissed batch may hand the same pill node to another batch; that
    // batch's unmount still needs focus recovery.
    dismissingRef.current = false
  }, [currentBatchId])
  const rememberFocus = (event: FocusEvent<HTMLDivElement>) => {
    hadPillFocusRef.current = true
    focusedNodeRef.current = event.target as HTMLElement
    if (restoringFocusRef.current) return
    const previous = event.relatedTarget as HTMLElement | null
    if (previous && !event.currentTarget.contains(previous)) {
      returnFocusRef.current = previous === document.body ? null : previous
    } else if (!previous) {
      // Pointer focus (or a programmatic focus with no predecessor) must not
      // reuse a stale element from an earlier keyboard session.
      returnFocusRef.current = null
    }
  }
  const forgetFocus = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    // While the previously focused node is still connected, a blur is a real
    // user move (even to <body>, which reports relatedTarget null) and must
    // clear the pending handoff. When the node is already gone (subtree swap),
    // keep the flag so the replacement control inherits focus.
    const focused = focusedNodeRef.current
    if (focused?.isConnected !== true) return
    if (next && event.currentTarget.contains(next)) return
    hadPillFocusRef.current = false
    focusedNodeRef.current = null
  }
  const batchId = batch?.id
  const batchStatus = batch?.status
  const fileName = batch?.fileName
  // completedAt survives a re-point, so labeling with an epoch is a
  // label-only re-run; the live status and badge should say so like the card.
  const rerunLabeling =
    batch?.status === "labeling" && batch.completedAt !== null

  const pillStyle = useMemo<React.CSSProperties>(
    () => ({
      left: "calc(50% - var(--agent-dock-width, 0px) / 2)",
      width: "min(26rem, calc(100vw - 2rem - var(--agent-dock-width, 0px)))",
    }),
    []
  )

  // A cross-tab dismissal or a vanished row can unmount the pill without
  // going through its dismiss button; hand focus to the restore control,
  // the pre-pill control, or <main> instead of stranding it on <body>.
  const restoreFocusAfterUnmount = useCallback(() => {
    if (!hadPillFocusRef.current) return
    const restore = () => {
      // The full-screen mobile dock unmounts the pill; restoring focus to a
      // page control behind that overlay would strand the keyboard user on an
      // invisible element. Move focus into the dock instead.
      const dock = document.querySelector<HTMLElement>(
        '[data-slot="agent-dock"]'
      )
      const mobile =
        typeof window.matchMedia === "function" &&
        window.matchMedia("not all and (min-width: 768px)").matches
      if (dock && mobile) {
        const close = dock.querySelector<HTMLElement>(
          'button[aria-label="Chat schließen"]'
        )
        if (close) {
          close.focus({ preventScroll: true })
          return
        }
      }
      const id = lastBatchIdRef.current
      const control = id
        ? document.getElementById(`import-restore-${id}`)
        : null
      if (control) {
        control.focus()
        return
      }
      const previous = returnFocusRef.current
      if (previous?.isConnected) {
        previous.focus({ preventScroll: true })
        return
      }
      document
        .querySelector<HTMLElement>("main")
        ?.focus({ preventScroll: true })
    }
    if (typeof requestAnimationFrame === "undefined") {
      restore()
      return
    }
    requestAnimationFrame(restore)
  }, [])

  // Publish the live height for the toast offset and the main bottom padding.
  // React 19 ref cleanup runs when the node unmounts (status switch, dismiss).
  const setPillNode = useCallback(
    (node: HTMLDivElement | null) => {
      pillNodeRef.current = node
      if (!node) return
      dismissingRef.current = false
      const root = document.documentElement
      const update = () => {
        root.style.setProperty(
          "--import-pill-height",
          `${Math.ceil(node.getBoundingClientRect().height)}px`
        )
      }
      update()
      if (typeof ResizeObserver === "undefined") {
        return () => {
          root.style.removeProperty("--import-pill-height")
          if (!dismissingRef.current) restoreFocusAfterUnmount()
        }
      }
      const observer = new ResizeObserver(update)
      observer.observe(node)
      return () => {
        observer.disconnect()
        root.style.removeProperty("--import-pill-height")
        if (!dismissingRef.current) restoreFocusAfterUnmount()
      }
    },
    [restoreFocusAfterUnmount]
  )

  // If focus was inside the pill when its subtree was replaced (the loading
  // button becomes the normal dismiss button, or a status branch swaps it),
  // React unmounts the focused node and browsers drop focus to <body>. Put it
  // on the replacement control instead of losing the keyboard position.
  useEffect(() => {
    if (!hadPillFocusRef.current) return
    // Only a control the render actually removed warrants a handoff; a plain
    // blur to <body> (or documentElement) is the user's deliberate move and
    // must not be overridden by a later poll.
    const focused = focusedNodeRef.current
    if (!focused || focused.isConnected) return
    const active = document.activeElement
    if (
      active !== null &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      return
    }
    const node = pillNodeRef.current
    if (!node) return
    hadPillFocusRef.current = false
    focusedNodeRef.current = null
    const button = node.querySelector<HTMLButtonElement>("button")
    restoringFocusRef.current = true
    ;(button ?? node).focus({ preventScroll: true })
    restoringFocusRef.current = false
  }, [batchId, batchStatus])

  // Announce discovery and stage changes, never the 1 Hz counter updates.
  // Terminal outcomes are toast-only, except when another tab already
  // acknowledged the toast: then this tab's live region carries the terminal
  // state once, so a screen-reader user here is not left with only a silent
  // visual badge change. The live region is inserted empty; writing text after
  // mount guarantees a content change for screen readers (and avoids
  // setState-in-effect).
  const batchUpdatedAt = batch?.updatedAt
  // Only terminal cards carry this detail; keeping it empty while active means
  // the live-region effect does not re-run on 1 Hz counter updates.
  const terminalSummary =
    batch === null || !isTerminalImportStatus(batchStatus ?? "")
      ? ""
      : [
          batchStatus === "failed" ? importErrorText(batch.error) : "",
          missingCategorySummary(batch),
        ]
          .filter(Boolean)
          .join(" · ")
  useEffect(() => {
    const node = statusRef.current
    if (!node) return
    const terminalMarker =
      batchId && batchStatus && batchUpdatedAt
        ? `${batchStatus}:${batchUpdatedAt}`
        : null
    const terminalKey =
      batchId !== undefined && terminalMarker !== null
        ? `${batchId}:${terminalMarker}`
        : null
    const acknowledgedTerminal =
      terminalKey !== null && terminalAnnouncements.has(terminalKey)
    let nextText: string
    if (
      acknowledgedTerminal &&
      batchId !== undefined &&
      terminalMarker !== null &&
      !hasAnnouncedTerminal(batchId, terminalMarker)
    ) {
      markAnnouncedTerminal(batchId, terminalMarker)
      nextText = `Import ${fileName}: ${
        batchRecompleted && batchStatus === "completed"
          ? "Kategorisierung abgeschlossen"
          : importStageLabel(batchStatus ?? "")
      }${terminalSummary ? ` · ${terminalSummary}` : ""}`
    } else {
      nextText =
        batchId &&
        batchStatus &&
        fileName &&
        !isTerminalImportStatus(batchStatus)
          ? isPollableImportStatus(batchStatus)
            ? `Import ${fileName}: ${
                rerunLabeling
                  ? "Kategorien werden erneut ermittelt…"
                  : importStageLabel(batchStatus)
              }`
            : `Import ${fileName}: Unbekannter Status (${batchStatus})`
          : ""
    }
    // Counter polls can re-run this effect with the same stage text; only a
    // real text change may reach the live region (the docs promise no 1 Hz
    // re-announcement).
    if (node.textContent !== nextText) node.textContent = nextText
  }, [
    batchId,
    batchStatus,
    batchUpdatedAt,
    batchRecompleted,
    fileName,
    hasAnnouncedTerminal,
    markAnnouncedTerminal,
    rerunLabeling,
    terminalAnnouncements,
    terminalSummary,
  ])

  // Only a known active stage keeps running in the background; terminal and
  // unknown-status pills are hints, so hiding one must not promise progress.
  const dismissIsHint =
    batch !== null &&
    (isTerminalImportStatus(batch.status) ||
      !isPollableImportStatus(batch.status))

  // The X/minimize unmounts the pill; hand keyboard focus to the history
  // row's restore control when that row is on screen (imports page), instead
  // of dropping focus to <body>.
  const dismiss = () => {
    const id = batch?.id ?? activeBatchId
    // The minus icon + title say "hide", but touch users never see the title;
    // confirm the background work explicitly. Hints just close.
    if (!dismissIsHint) {
      toast.info("Import läuft weiter", {
        description: batch
          ? `${batch.fileName} wird im Hintergrund weiter verarbeitet.`
          : "Der Import wird im Hintergrund weiter verarbeitet.",
      })
    }
    dismissingRef.current = true
    clearActive()
    if (typeof requestAnimationFrame === "undefined") return
    requestAnimationFrame(() => {
      // Prefer the history row's restore control; it only exists for an
      // active, non-visible row on the imports page. A terminal hint or any
      // other route falls back to the main landmark instead of <body>.
      const restore = id
        ? document.getElementById(`import-restore-${id}`)
        : null
      if (restore) {
        restore.focus()
        return
      }
      // A keyboard user who tabbed in from a page control should continue from
      // that control (the pill is DOM-last), not jump back to the top via the
      // main landmark. Pointer/programmatic focus falls through to <main>.
      const previous = returnFocusRef.current
      if (previous?.isConnected) {
        previous.focus({ preventScroll: true })
        return
      }
      // preventScroll: focusing the full-page landmark must not jump the page
      // back to the top after a bottom-of-page dismissal.
      document
        .querySelector<HTMLElement>("main")
        ?.focus({ preventScroll: true })
    })
  }

  const dismissButton = (hint: boolean) => (
    <Button
      variant="ghost"
      // 32px rather than the old 24px: the dismiss control is the only touch
      // affordance on the pill.
      className="size-8 shrink-0"
      aria-label={
        hint
          ? "Import-Hinweis ausblenden"
          : "Import-Fortschritt ausblenden (Import läuft weiter)"
      }
      title={hint ? "Ausblenden" : "Nur ausblenden – der Import läuft weiter"}
      onClick={dismiss}
    >
      {hint ? <X className="size-4" /> : <Minus className="size-4" />}
    </Button>
  )

  useMinuteTick(batch !== null && isTerminalImportStatus(batch.status))

  if (!batch) {
    // An active id without a row yet (first fetch after a local start or a
    // history restore) still gets a visible, dismissible placeholder instead
    // of silently doing nothing.
    if (!activeBatchId) return null
    return (
      <div
        id="import-progress-pill"
        tabIndex={-1}
        role="region"
        aria-label="Import-Fortschritt"
        onFocus={rememberFocus}
        onBlur={forgetFocus}
        ref={setPillNode}
        style={pillStyle}
        // Below dialogs/sheets and the mobile agent dock (z-50), above content.
        className="fixed bottom-4 z-30 -translate-x-1/2 rounded-lg border bg-background/95 p-4 shadow-lg backdrop-blur outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-sm font-medium text-muted-foreground">
            Import-Fortschritt wird geladen…
          </p>
          {dismissButton(false)}
        </div>
      </div>
    )
  }

  const terminal = isTerminalImportStatus(batch.status)
  const badgeLabel =
    batchRecompleted && batch.status === "completed"
      ? "Kategorisierung abgeschlossen"
      : rerunLabeling
        ? "Kategorien werden erneut ermittelt…"
        : terminal || isPollableImportStatus(batch.status)
          ? importStageLabel(batch.status)
          : `Unbekannter Status (${batch.status})`
  const labelsProcessed = batch.labelsDone + batch.labelsFailed
  const rowsProcessed =
    batch.rowsImported + batch.rowsDuplicate + batch.rowsUpdated
  const labelProgress = importProgressPercent(
    labelsProcessed,
    batch.labelsTotal,
    false
  )
  const rowProgress = importProgressPercent(
    rowsProcessed,
    batch.rowsTotal,
    false
  )
  const missingSummary = missingCategorySummary(batch)
  const age = terminal ? importOutcomeAge(batch.updatedAt) : ""
  const ageSuffix = age ? ` · ${age}` : ""

  return (
    <div
      id="import-progress-pill"
      tabIndex={-1}
      role="region"
      aria-label="Import-Fortschritt"
      onFocus={rememberFocus}
      onBlur={forgetFocus}
      ref={setPillNode}
      style={pillStyle}
      // Below dialogs/sheets and the mobile agent dock (z-50), above content.
      className="fixed bottom-4 z-30 -translate-x-1/2 rounded-lg border bg-background/95 p-4 shadow-lg backdrop-blur outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        ref={statusRef}
        className="sr-only"
        role="status"
        aria-live="polite"
      />
      <div className="mb-2 flex items-center justify-between gap-2">
        <p
          className="min-w-0 flex-1 truncate text-sm font-medium"
          title={batch.fileName}
        >
          {batch.fileName}
        </p>
        {/* The badge may carry an arbitrary persisted status or a long
            re-run sentence: let it shrink/truncate instead of pushing the
            dismiss control out of the pill at narrow widths or text zoom. */}
        <div className="flex min-w-0 shrink items-center gap-2">
          <Badge
            className="max-w-full min-w-0 shrink truncate"
            title={badgeLabel}
            variant={
              batch.status === "failed"
                ? "destructive"
                : terminal
                  ? "secondary"
                  : "default"
            }
          >
            {badgeLabel}
          </Badge>
          {dismissButton(dismissIsHint)}
        </div>
      </div>
      {!terminal ? (
        <div className="space-y-2">
          {batch.rowsTotal > 0 &&
          (batch.status === "parsing" || batch.status === "importing") ? (
            <div>
              <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                <span>Zeilen</span>
                <span>
                  {rowsProcessed} / {batch.rowsTotal}
                </span>
              </div>
              <Progress
                value={rowProgress}
                aria-label="Zeilen im Import-Fortschritt"
                aria-valuetext={`${rowsProcessed} von ${batch.rowsTotal}`}
              />
            </div>
          ) : null}
          {batch.labelsTotal > 0 &&
          (batch.status === "labeling" || batch.status === "importing") ? (
            <div>
              <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                <span>Kategorisierung</span>
                <span>
                  {labelsProcessed}/{batch.labelsTotal}
                  {batch.labelsFailed > 0
                    ? ` (${batch.labelsFailed} fehlgeschlagen)`
                    : ""}
                </span>
              </div>
              <Progress
                value={labelProgress}
                aria-label="Kategorisierung im Import-Fortschritt"
                aria-valuetext={`${labelsProcessed} von ${batch.labelsTotal}`}
              />
            </div>
          ) : null}
          {!isPollableImportStatus(batch.status) ? (
            <p className="text-xs break-words text-muted-foreground">
              Dieser Import-Status wird von dieser Version nicht unterstützt.
            </p>
          ) : null}
        </div>
      ) : batch.status === "completed" ? (
        <p className="text-xs break-words text-muted-foreground">
          {batchRecompleted
            ? "Kategorien erneut ermittelt"
            : `${batch.rowsImported} neu · ${duplicateLabel(
                batch.rowsDuplicate
              )}${
                batch.rowsUpdated > 0
                  ? ` · ${batch.rowsUpdated} aktualisiert`
                  : ""
              }`}
          {missingSummary ? ` · ${missingSummary}` : ""}
          {ageSuffix}
        </p>
      ) : (
        <p className="text-xs break-words text-destructive">
          {importErrorText(batch.error)}
          {missingSummary ? ` · ${missingSummary}` : ""}
          {ageSuffix}
        </p>
      )}
    </div>
  )
}

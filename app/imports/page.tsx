"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Upload, FolderOpen, RefreshCw, FileSpreadsheet } from "lucide-react"
import { toast } from "sonner"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { useActiveImport } from "@/components/active-import-provider"
import { useMinuteTick } from "@/hooks/use-minute-tick"
import { cn } from "@/lib/utils"
import { apiFetch } from "@/lib/api-fetch"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
  missingCategorySummary,
  rowsLabel,
} from "@/lib/import/format"
import { importProgressPercent } from "@/lib/import/progress"
import {
  importHistoryStatusLabel,
  isPollableImportStatus,
  isTerminalImportStatus,
} from "@/lib/import/status"
import type { ImportHistoryResponse } from "@/lib/contracts/imports"

function ImportDropzone() {
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [isUploading, setIsUploading] = React.useState(false)
  const { startPolling } = useActiveImport()
  const queryClient = useQueryClient()

  const upload = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".csv")) {
      toast.error("Nur CSV-Dateien werden unterstützt", {
        description: file.name,
      })
      return
    }
    setIsUploading(true)
    try {
      const body = new FormData()
      body.append("file", file)
      const res = await apiFetch("/api/imports", { method: "POST", body })
      const data = (await res.json()) as {
        batchId?: string
        error?: string
        message?: string
      }
      if (res.status === 202 && data.batchId) {
        toast.success("Import gestartet", { description: file.name })
        startPolling(data.batchId)
        void queryClient.invalidateQueries({ queryKey: ["imports"] })
      } else if (res.status === 409) {
        toast.error("Es läuft bereits ein Import.")
      } else {
        toast.error("Import fehlgeschlagen", {
          description: importErrorText(data.error ?? data.message ?? null),
        })
      }
    } catch {
      toast.error("Import fehlgeschlagen", {
        description: "Netzwerkfehler. Bitte erneut versuchen.",
      })
    } finally {
      setIsUploading(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Neuer Import</CardTitle>
        <CardDescription>
          CSV-Export hierher ziehen oder auswählen. Die Verarbeitung erfolgt im
          Hintergrund; Duplikate werden automatisch erkannt.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div
          className={cn(
            "flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-8 text-center transition-colors",
            "hover:border-primary/50 hover:bg-accent/40"
          )}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            const file = e.dataTransfer.files[0]
            if (file) void upload(file)
          }}
        >
          <Upload className="size-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            CSV-Datei hier ablegen
          </p>
          <input
            ref={inputRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void upload(f)
              e.target.value = ""
            }}
          />
          <Button
            disabled={isUploading}
            onClick={() => inputRef.current?.click()}
          >
            <FolderOpen className="size-4" />
            {isUploading ? "Wird hochgeladen…" : "Datei auswählen"}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

function RetryLabelingButton() {
  const [busy, setBusy] = React.useState(false)
  const queryClient = useQueryClient()

  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        try {
          const res = await apiFetch("/api/labels/retry", { method: "POST" })
          const data = (await res.json()) as {
            queued?: number
            message?: string
          }
          if (res.status === 202) {
            if ((data.queued ?? 0) > 0) {
              toast.success(
                `Kategorisierung erneut eingeplant: ${data.queued} ${
                  data.queued === 1 ? "Transaktion" : "Transaktionen"
                }`,
                { description: "Die Verarbeitung läuft im Hintergrund." }
              )
            } else {
              toast.info("Keine Transaktionen zum erneuten Versuch vorhanden.")
            }
            void queryClient.invalidateQueries({ queryKey: ["imports"] })
            void queryClient.invalidateQueries({ queryKey: ["import"] })
            void queryClient.invalidateQueries({ queryKey: ["transactions"] })
            void queryClient.invalidateQueries({ queryKey: ["analytics"] })
            void queryClient.invalidateQueries({ queryKey: ["categories"] })
          } else {
            // The route's `message` is a raw technical error (e.g. a SQLITE
            // failure); keep the German-only UI and let the server log hold
            // the detail.
            toast.error("Erneuter Versuch fehlgeschlagen", {
              description: "Bitte versuche es erneut.",
            })
          }
        } catch {
          toast.error("Erneuter Versuch fehlgeschlagen", {
            description: "Netzwerkfehler. Bitte erneut versuchen.",
          })
        } finally {
          setBusy(false)
        }
      }}
    >
      <RefreshCw className={cn("size-4", busy && "animate-spin")} />
      Kategorisierung erneut versuchen
    </Button>
  )
}

function ActiveImportCard() {
  const { batch, batchRecompleted, activeBatchId } = useActiveImport()
  useMinuteTick(batch !== null && isTerminalImportStatus(batch.status))
  if (!batch || !activeBatchId) return null

  const terminal = isTerminalImportStatus(batch.status)
  const polling = isPollableImportStatus(batch.status)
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
  // A `labeling` row with a completion epoch is a label-only re-run (label
  // deletion/rule apply/manual retry), not a fresh import: the original import
  // counts are no longer the story, so show the re-categorization copy and
  // only the label bar.
  const rerunLabeling =
    !terminal && batch.status === "labeling" && batch.completedAt !== null
  const showRowProgress =
    batch.status === "parsing" || batch.status === "importing"
  const showLabelProgress =
    batch.status === "labeling" || batch.status === "importing"
  const badgeLabel =
    batchRecompleted && batch.status === "completed"
      ? "Kategorisierung abgeschlossen"
      : terminal || polling
        ? // Compact badge: the card description carries the long stage
          // sentence (and the original counts would crowd the title).
          importHistoryStatusLabel(batch.status)
        : `Unbekannter Status (${batch.status})`

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle
            className="min-w-0 flex-1 truncate text-base"
            title={batch.fileName}
          >
            {batch.fileName}
          </CardTitle>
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
        </div>
        <CardDescription>
          {batchRecompleted && batch.status === "completed" ? (
            <>Kategorien erneut ermittelt</>
          ) : rerunLabeling ? (
            <>Kategorien werden erneut ermittelt…</>
          ) : batch.status === "parsing" && batch.rowsTotal === 0 ? (
            <>CSV wird gelesen…</>
          ) : (
            <>
              {rowsLabel(batch.rowsTotal)} · {batch.rowsImported} neu ·{" "}
              {duplicateLabel(batch.rowsDuplicate)}
              {batch.rowsUpdated > 0
                ? ` · ${batch.rowsUpdated} aktualisiert`
                : ""}
            </>
          )}
          {terminal && missingSummary ? ` · ${missingSummary}` : ""}
          {ageSuffix}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!terminal && polling && (
          <>
            {showRowProgress && batch.rowsTotal > 0 && (
              <div>
                <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                  <span>Zeilen</span>
                  <span>
                    {rowsProcessed}/{batch.rowsTotal}
                  </span>
                </div>
                <Progress
                  value={rowProgress}
                  aria-label="Zeilen in der Import-Karte"
                  aria-valuetext={`${rowsProcessed} von ${batch.rowsTotal}`}
                />
              </div>
            )}
            {showLabelProgress && batch.labelsTotal > 0 && (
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
                  aria-label="Kategorisierung in der Import-Karte"
                  aria-valuetext={`${labelsProcessed} von ${batch.labelsTotal}`}
                />
              </div>
            )}
          </>
        )}
        {batch.status === "failed" && (
          <p className="text-sm break-words text-destructive">
            {importErrorText(batch.error)}
          </p>
        )}
        {!terminal && !polling ? (
          <p className="text-sm text-muted-foreground">
            Dieser Import-Status wird von dieser Version nicht unterstützt.
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

function HistoryTable() {
  const { showBatch, activeBatchId } = useActiveImport()
  const { data, isLoading, isError, refetch } = useQuery<ImportHistoryResponse>(
    {
      queryKey: ["imports"],
      queryFn: async () => {
        const res = await apiFetch("/api/imports/history")
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      },
      refetchInterval: 5000,
    }
  )

  const retryPendingRef = React.useRef(false)
  const retryBlurredRef = React.useRef(false)

  const retryHistory = async (button: HTMLButtonElement) => {
    retryPendingRef.current = true
    retryBlurredRef.current = false
    const result = await refetch()
    retryPendingRef.current = false
    if (result.isError) return
    const movedDuringRequest = retryBlurredRef.current
    requestAnimationFrame(() => {
      // Only take over when the retry button was focused (or its unmount
      // dropped focus to <body>); a user who moved elsewhere while the
      // request was in flight keeps their focus.
      if (movedDuringRequest) return
      const active = document.activeElement
      const lostFocus =
        active === button ||
        active === document.body ||
        active === document.documentElement ||
        active === null
      if (!lostFocus) return
      document
        .getElementById("import-history-title")
        ?.focus({ preventScroll: true })
    })
  }

  const historyError = (message: string) => (
    <div className="flex flex-wrap items-center justify-between gap-2 py-3">
      <p role="alert" className="text-sm text-destructive">
        {message}
      </p>
      <Button
        variant="outline"
        size="sm"
        onClick={(event) => void retryHistory(event.currentTarget)}
        onFocus={() => {
          // A user who moves away and returns before the request settles still
          // owns the button at success time; do not remember the old blur.
          retryBlurredRef.current = false
        }}
        onBlur={() => {
          if (retryPendingRef.current) retryBlurredRef.current = true
        }}
      >
        Erneut versuchen
      </Button>
    </div>
  )

  return (
    <Card>
      <CardHeader>
        <h2
          id="import-history-title"
          tabIndex={-1}
          className="w-fit rounded-sm font-heading text-base leading-snug font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Import-Verlauf
        </h2>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Lädt…</p>
        ) : isError && data === undefined ? (
          historyError("Der Import-Verlauf konnte nicht geladen werden.")
        ) : (
          <>
            {isError
              ? historyError(
                  "Der Import-Verlauf konnte nicht aktualisiert werden."
                )
              : null}
            {(data?.batches.length ?? 0) === 0 ? (
              <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <FileSpreadsheet className="size-4" /> Noch keine Imports.
              </p>
            ) : (
              <div className="space-y-2">
                {data!.batches.map((b) => (
                  <div
                    key={b.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p
                        className="truncate text-sm font-medium"
                        title={b.fileName}
                      >
                        {b.fileName}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Erstellt {new Date(b.createdAt).toLocaleString("de-DE")}{" "}
                        · {b.rowsImported} neu ·{" "}
                        {duplicateLabel(b.rowsDuplicate)}
                        {b.rowsUpdated > 0
                          ? ` · ${b.rowsUpdated} aktualisiert`
                          : ""}
                        {isTerminalImportStatus(b.status) &&
                        missingCategorySummary(b)
                          ? ` · ${missingCategorySummary(b)}`
                          : ""}
                        {isTerminalImportStatus(b.status)
                          ? ` · Ende ${new Date(b.updatedAt).toLocaleString(
                              "de-DE"
                            )}`
                          : ""}
                      </p>
                      {(b.status === "failed" || b.error) && (
                        <p className="mt-1 text-xs break-words text-destructive">
                          {importErrorText(b.error)}
                        </p>
                      )}
                      {!isTerminalImportStatus(b.status) &&
                      !isPollableImportStatus(b.status) ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Dieser Import-Status wird von dieser Version nicht
                          unterstützt.
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {isPollableImportStatus(b.status) &&
                        b.id !== activeBatchId && (
                          <Button
                            id={`import-restore-${b.id}`}
                            variant="ghost"
                            size="sm"
                            aria-label={`Fortschritt anzeigen: ${b.fileName}`}
                            onClick={() => {
                              // Hand the row over as a placeholder: the pill shows
                              // immediately and records the run's real completedAt
                              // epoch if dismissed before the query resolves.
                              showBatch(b.id, b)
                              requestAnimationFrame(() => {
                                const pill = document.getElementById(
                                  "import-progress-pill"
                                )
                                if (pill) {
                                  pill.focus()
                                  return
                                }
                                // The row vanished before the pill mounted:
                                // keep focus on the stable history heading
                                // rather than dropping it to <body>.
                                document
                                  .getElementById("import-history-title")
                                  ?.focus({ preventScroll: true })
                              })
                            }}
                          >
                            Fortschritt anzeigen
                          </Button>
                        )}
                      <Badge
                        className="max-w-full min-w-0 truncate"
                        title={importHistoryStatusLabel(b.status)}
                        variant={
                          b.status === "failed"
                            ? "destructive"
                            : b.status === "completed"
                              ? "secondary"
                              : "default"
                        }
                      >
                        {importHistoryStatusLabel(b.status)}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

export default function ImportsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-serif text-2xl font-semibold tracking-tight">
          Imports
        </h1>
        <p className="text-sm text-muted-foreground">
          CSV-Exporte importieren und Verlauf einsehen.
        </p>
      </div>
      {/* @min-[1024px] (container query on <main>) instead of viewport
          lg: this page reflows against the space left of the agent dock,
          like the dashboard grids (see app/page.tsx). */}
      <div className="grid gap-4 @min-[1024px]:grid-cols-2">
        <ImportDropzone />
        <ActiveImportCard />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm text-muted-foreground">
          Konfiguration: LLM-URL (llama-server) und Kategoriensprache werden
          über Umgebungsvariablen gesetzt (LLM_BASE_URL, LLM_LANGUAGE).
        </p>
        <RetryLabelingButton />
      </div>
      <HistoryTable />
    </div>
  )
}

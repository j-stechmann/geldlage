"use client"

import { useEffect, useRef } from "react"
import { X } from "lucide-react"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useActiveImport } from "@/components/active-import-provider"
import { duplicateLabel, importErrorText } from "@/lib/import/format"
import { importProgressPercent, missingLabelCount } from "@/lib/import/progress"
import { importStageLabel, isTerminalImportStatus } from "@/lib/import/status"

export function ImportProgressPill() {
  const { batch, clearActive } = useActiveImport()
  const statusRef = useRef<HTMLSpanElement>(null)
  const batchId = batch?.id
  const batchStatus = batch?.status
  const fileName = batch?.fileName

  // Announce discovery and stage changes, never the 1 Hz counter updates.
  // The live region is inserted empty; writing text after mount guarantees a
  // content change for screen readers (and avoids setState-in-effect).
  useEffect(() => {
    const node = statusRef.current
    if (!node) return
    node.textContent =
      batchId && batchStatus && fileName && !isTerminalImportStatus(batchStatus)
        ? `Import ${fileName}: ${importStageLabel(batchStatus)}`
        : ""
  }, [batchId, batchStatus, fileName])

  if (!batch) return null

  const terminal = isTerminalImportStatus(batch.status)
  const labelProgress = importProgressPercent(
    batch.labelsDone + batch.labelsFailed,
    batch.labelsTotal
  )
  const rowProgress = importProgressPercent(
    batch.rowsImported + batch.rowsDuplicate + batch.rowsUpdated,
    batch.rowsTotal
  )
  const missing = missingLabelCount(batch)

  return (
    <div
      role="region"
      aria-label="Import-Fortschritt"
      // Below dialogs/sheets and the mobile agent dock (z-50), above content.
      className="fixed bottom-4 left-1/2 z-30 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border bg-background/95 p-4 shadow-lg backdrop-blur"
    >
      <span
        ref={statusRef}
        className="sr-only"
        role="status"
        aria-live="polite"
      />
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="truncate text-sm font-medium">{batch.fileName}</p>
        <div className="flex items-center gap-2">
          <Badge
            variant={
              batch.status === "failed"
                ? "destructive"
                : terminal
                  ? "secondary"
                  : "default"
            }
          >
            {importStageLabel(batch.status)}
          </Badge>
          <Button
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label={
              terminal
                ? "Import-Hinweis ausblenden"
                : "Import-Fortschritt ausblenden (Import läuft weiter)"
            }
            title={
              terminal
                ? "Ausblenden"
                : "Nur ausblenden – der Import läuft weiter"
            }
            onClick={clearActive}
          >
            <X className="size-4" />
          </Button>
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
                  {batch.rowsImported + batch.rowsDuplicate + batch.rowsUpdated}{" "}
                  / {batch.rowsTotal}
                </span>
              </div>
              <Progress value={rowProgress} aria-label="Zeilen" />
            </div>
          ) : null}
          {batch.labelsTotal > 0 &&
          (batch.status === "labeling" || batch.status === "importing") ? (
            <div>
              <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                <span>Kategorisierung</span>
                <span>
                  {batch.labelsDone + batch.labelsFailed}/{batch.labelsTotal}
                  {batch.labelsFailed > 0
                    ? ` (${batch.labelsFailed} fehlgeschlagen)`
                    : ""}
                </span>
              </div>
              <Progress value={labelProgress} aria-label="Kategorisierung" />
            </div>
          ) : null}
        </div>
      ) : batch.status === "completed" ? (
        <p className="text-xs text-muted-foreground">
          {batch.rowsImported} neu importiert ·{" "}
          {duplicateLabel(batch.rowsDuplicate)}
          {batch.rowsUpdated > 0 ? ` · ${batch.rowsUpdated} aktualisiert` : ""}
          {missing > 0
            ? ` · ${missing} ohne Kategorie${
                batch.labelsFailed > 0
                  ? `, davon ${batch.labelsFailed} fehlgeschlagen`
                  : ""
              } (erneut versuchen auf der Imports-Seite)`
            : ""}
        </p>
      ) : (
        <p className="text-xs text-destructive">
          {importErrorText(batch.error)}
        </p>
      )}
    </div>
  )
}

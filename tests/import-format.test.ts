import { describe, expect, it } from "vitest"
import { duplicateLabel, importErrorText } from "@/lib/import/format"
import {
  IMPORT_HISTORY_STATUS_LABELS,
  IMPORT_STAGE_LABELS,
  importHistoryStatusLabel,
  importStageLabel,
  type ImportStatus,
} from "@/lib/import/status"

const IMPORT_STATUSES: ImportStatus[] = [
  "parsing",
  "importing",
  "labeling",
  "completed",
  "failed",
]

describe("duplicateLabel", () => {
  it("singularizes exactly one duplicate and pluralizes the rest", () => {
    expect(duplicateLabel(0)).toBe("0 Duplikate")
    expect(duplicateLabel(1)).toBe("1 Duplikat")
    expect(duplicateLabel(2)).toBe("2 Duplikate")
  })
})

describe("importErrorText", () => {
  it("maps the persisted restart error to user-facing German", () => {
    expect(importErrorText("interrupted by server restart")).toBe(
      "Vom Serverneustart unterbrochen"
    )
  })

  it("passes other messages through and handles a missing error", () => {
    expect(importErrorText("parse failed: row 3")).toBe("parse failed: row 3")
    // A Map, not a plain-object lookup: prototype keys are ordinary messages.
    expect(importErrorText("constructor")).toBe("constructor")
    expect(importErrorText(null)).toBe("Unbekannter Fehler")
  })
})

describe("import status labels", () => {
  it("covers every known status in both label maps", () => {
    for (const status of IMPORT_STATUSES) {
      expect(importStageLabel(status)).toBe(IMPORT_STAGE_LABELS[status])
      expect(importHistoryStatusLabel(status)).toBe(
        IMPORT_HISTORY_STATUS_LABELS[status]
      )
    }
  })

  it("renders an unknown persisted status verbatim instead of an empty label", () => {
    // API rows are unvalidated DB text; a value this build does not know must
    // stay visible to the user.
    expect(importStageLabel("queued")).toBe("queued")
    expect(importHistoryStatusLabel("queued")).toBe("queued")
  })
})

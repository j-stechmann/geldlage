import { describe, expect, it } from "vitest"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
  importProgressPercent,
  missingLabelCount,
  rowsLabel,
} from "@/lib/import/format"
import {
  IMPORT_HISTORY_STATUS_LABELS,
  IMPORT_STAGE_LABELS,
  IMPORT_STATUSES,
  importHistoryStatusLabel,
  importStageLabel,
  isPollableImportStatus,
} from "@/lib/import/status"

describe("duplicateLabel", () => {
  it("singularizes exactly one duplicate and pluralizes the rest", () => {
    expect(duplicateLabel(0)).toBe("0 Duplikate")
    expect(duplicateLabel(1)).toBe("1 Duplikat")
    expect(duplicateLabel(2)).toBe("2 Duplikate")
  })
})

describe("rowsLabel", () => {
  it("singularizes exactly one row", () => {
    expect(rowsLabel(0)).toBe("0 Zeilen")
    expect(rowsLabel(1)).toBe("1 Zeile")
    expect(rowsLabel(2)).toBe("2 Zeilen")
  })
})

describe("missingLabelCount", () => {
  it("counts failed and exhausted-pending rows as missing", () => {
    expect(missingLabelCount({ labelsTotal: 10, labelsDone: 7 })).toBe(3)
    expect(missingLabelCount({ labelsTotal: 10, labelsDone: 10 })).toBe(0)
    // Clamp a drifting counter rather than render a negative count.
    expect(missingLabelCount({ labelsTotal: 3, labelsDone: 4 })).toBe(0)
  })
})

describe("importProgressPercent", () => {
  it("stays below 100 while work remains and hits 100 on completion", () => {
    expect(importProgressPercent(0, 0)).toBe(0)
    expect(importProgressPercent(999, 1000)).toBe(99)
    expect(importProgressPercent(1000, 1000)).toBe(100)
  })
})

describe("importOutcomeAge", () => {
  const now = Date.parse("2026-02-01T12:00:00.000Z")
  it("returns relative German ages and nothing for just-now/invalid input", () => {
    expect(importOutcomeAge("2026-02-01T11:59:30.000Z", now)).toBe("")
    expect(importOutcomeAge("2026-02-01T11:55:00.000Z", now)).toBe("vor 5 Min.")
    expect(importOutcomeAge("2026-02-01T10:00:00.000Z", now)).toBe("vor 2 Std.")
    expect(importOutcomeAge("2026-01-31T12:00:00.000Z", now)).toBe("vor 1 Tag")
    expect(importOutcomeAge("2026-01-29T12:00:00.000Z", now)).toBe(
      "vor 3 Tagen"
    )
    expect(importOutcomeAge("not-a-date", now)).toBe("")
  })
})

describe("importErrorText", () => {
  it("maps the persisted restart error to user-facing German", () => {
    expect(importErrorText("interrupted by server restart")).toBe(
      "Der Import wurde durch einen Serverneustart unterbrochen."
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

  it("polls only the known active stages", () => {
    for (const status of ["parsing", "importing", "labeling"]) {
      expect(isPollableImportStatus(status)).toBe(true)
    }
    for (const status of ["completed", "failed", "queued"]) {
      expect(isPollableImportStatus(status)).toBe(false)
    }
  })
})

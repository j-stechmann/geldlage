import { describe, expect, it } from "vitest"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
  missingCategoryLabel,
  missingCategorySummary,
  rowsLabel,
} from "@/lib/import/format"
import {
  ACTIVE_IMPORT_STATUSES,
  IMPORT_HISTORY_STATUS_LABELS,
  IMPORT_STAGE_LABELS,
  IMPORT_STATUSES,
  STUCK_IMPORT_STATUSES,
  TERMINAL_IMPORT_STATUSES,
  importHistoryStatusLabel,
  importPollInterval,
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

describe("missingCategoryLabel", () => {
  it("keeps the noun and singularizes one missing row", () => {
    expect(missingCategoryLabel(1)).toBe("1 Zeile ohne Kategorie")
    expect(missingCategoryLabel(3)).toBe("3 Zeilen ohne Kategorie")
  })
})

describe("missingCategorySummary", () => {
  it("includes the failed share consistently and is empty when nothing is missing", () => {
    expect(
      missingCategorySummary({
        labelsTotal: 10,
        labelsDone: 10,
        labelsFailed: 0,
      })
    ).toBe("")
    expect(
      missingCategorySummary({
        labelsTotal: 10,
        labelsDone: 7,
        labelsFailed: 0,
      })
    ).toBe("3 Zeilen ohne Kategorie")
    expect(
      missingCategorySummary({
        labelsTotal: 10,
        labelsDone: 7,
        labelsFailed: 1,
      })
    ).toBe("3 Zeilen ohne Kategorie, davon 1 fehlgeschlagen")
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

  it("maps known parser/job messages to German", () => {
    expect(importErrorText("parse failed: row 3")).toBe(
      "Die CSV-Datei konnte nicht gelesen werden."
    )
    expect(importErrorText('missing column "Betrag (€)" in header row')).toBe(
      "In der Kopfzeile fehlt die Spalte „Betrag (€)“."
    )
    expect(importErrorText('row 7: malformed amount "x"')).toBe(
      "Zeile 7 enthält einen ungültigen Wert."
    )
    expect(
      importErrorText("could not resolve account DE02120300000000202051")
    ).toBe("Das Konto DE02120300000000202051 konnte nicht zugeordnet werden.")
    expect(importErrorText("file is empty")).toBe("Die Datei ist leer.")
    expect(importErrorText("file too large (max 25 MB)")).toBe(
      "Die Datei ist zu groß (max. 25 MB)."
    )
    expect(importErrorText("internal_error")).toBe(
      "Beim Import ist ein interner Fehler aufgetreten."
    )
  })

  it("falls back generically for unknown messages and a missing error", () => {
    // Prototype keys are ordinary unknown messages, not Map lookups.
    expect(importErrorText("constructor")).toBe(
      "Der Import ist fehlgeschlagen. Bitte versuche es erneut."
    )
    expect(importErrorText(null)).toBe("Unbekannter Fehler")
    expect(importErrorText("")).toBe("Unbekannter Fehler")
    expect(importErrorText("   ")).toBe("Unbekannter Fehler")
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

  it("never resolves Object.prototype members as status labels", () => {
    // A hand-edited/unknown DB row can carry a prototype key. Indexing the
    // plain label object would return Object.prototype.constructor etc. — a
    // function, which React cannot render as a child.
    for (const status of ["constructor", "toString", "__proto__"]) {
      expect(importStageLabel(status)).toBe(status)
      expect(importHistoryStatusLabel(status)).toBe(status)
    }
  })

  it("partitions every canonical status into disjoint active/terminal sets", () => {
    for (const status of IMPORT_STATUSES) {
      const active = (ACTIVE_IMPORT_STATUSES as readonly string[]).includes(
        status
      )
      const terminal = (TERMINAL_IMPORT_STATUSES as readonly string[]).includes(
        status
      )
      expect(active || terminal).toBe(true)
      expect(active && terminal).toBe(false)
    }
    // Startup recovery is a subset of the active stages and must not claim a
    // labeling batch (the worker resumes it, ADR-0011).
    for (const status of STUCK_IMPORT_STATUSES) {
      expect(ACTIVE_IMPORT_STATUSES as readonly string[]).toContain(status)
    }
    expect(STUCK_IMPORT_STATUSES as readonly string[]).not.toContain("labeling")
  })

  it("polls only the known active stages", () => {
    for (const status of ["parsing", "importing", "labeling"]) {
      expect(isPollableImportStatus(status)).toBe(true)
      expect(importPollInterval(status)).toBe(1000)
    }
    for (const status of ["completed", "failed", "queued"]) {
      expect(isPollableImportStatus(status)).toBe(false)
      expect(importPollInterval(status)).toBe(false)
    }
    // No data yet (initial/error) keeps trying.
    expect(importPollInterval(undefined)).toBe(1000)
  })
})

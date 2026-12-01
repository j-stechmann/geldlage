import { describe, expect, it } from "vitest"
import {
  duplicateLabel,
  importErrorText,
  importOutcomeAge,
  missingCategoryLabel,
  missingCategorySummary,
  rowsLabel,
} from "@/lib/import/format"
import { IMPORT_ERROR_SERVER_RESTART } from "@/lib/import/errors"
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
    // A legacy/hand-edited value with surrounding whitespace must still match
    // the exact persisted sentinel instead of falling through to the generic
    // failure sentence.
    expect(importErrorText("  interrupted by server restart\n")).toBe(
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

  it("maps every persisted parser/upload/job message the app can emit", () => {
    // Keep this table in step with the throw sites in lib/csv/parser.ts,
    // lib/import/pipeline.ts and app/api/imports/route.ts: a reworded server
    // message would otherwise fall through to the generic sentence.
    const cases: Array<[string, string]> = [
      [
        "missing preamble: no account row before header",
        "Die CSV-Datei enthält keine Kontozeile.",
      ],
      [
        "preamble row 1: missing account name",
        "In der Kontozeile fehlt der Kontoname.",
      ],
      [
        'preamble row 1: invalid or missing account IBAN "DE-"',
        "Die IBAN in der Kontozeile ist ungültig oder fehlt.",
      ],
      [
        'cannot parse Kontostand date from "Kontostand vom 31.13.2026"',
        "Das Datum des Kontostands ist ungültig.",
      ],
      ["Kontostand row has no amount", "Beim Kontostand fehlt der Betrag."],
      [
        'header row not found: no cell equals "Buchungsdatum"',
        "In der CSV-Datei wurde keine DKB-Kopfzeile gefunden.",
      ],
      [
        "CSV syntax error: Invalid Closing Quote at line 3",
        "Die CSV-Datei ist syntaktisch fehlerhaft.",
      ],
      [
        'missing column "Betrag (€)" in header row',
        "In der Kopfzeile fehlt die Spalte „Betrag (€)“.",
      ],
      [
        "row 5: Ausgang but amount is positive (100)",
        "Zeile 5: Das Vorzeichen des Betrags passt nicht zum Umsatztyp.",
      ],
      [
        'row 5: invalid Umsatztyp "Foo" (expected Ausgang|Eingang)',
        "Zeile 5 enthält einen ungültigen Wert.",
      ],
      [
        "dedupe invariant violated: imported(1) + duplicates(2) !== total(4)",
        "Beim Import ist ein interner Fehler aufgetreten.",
      ],
      [
        "parse failed: unexpected token",
        "Die CSV-Datei konnte nicht gelesen werden.",
      ],
      [
        "could not resolve account DE02120300000000202051",
        "Das Konto DE02120300000000202051 konnte nicht zugeordnet werden.",
      ],
      ["no file provided (field name: 'file')", "Keine Datei ausgewählt."],
      ["file too large (max 25 MB)", "Die Datei ist zu groß (max. 25 MB)."],
      ["file is empty", "Die Datei ist leer."],
      ["failed to inspect file", "Die Datei konnte nicht geprüft werden."],
      ["internal_error", "Beim Import ist ein interner Fehler aufgetreten."],
      ["import_in_progress", "Es läuft bereits ein Import."],
      [
        IMPORT_ERROR_SERVER_RESTART,
        "Der Import wurde durch einen Serverneustart unterbrochen.",
      ],
    ]

    for (const [message, expected] of cases) {
      expect(importErrorText(message)).toBe(expected)
    }
  })

  it("falls back generically for unknown messages and a missing error", () => {
    // Prototype keys are ordinary unknown messages, not Map lookups.
    expect(importErrorText("constructor")).toBe(
      "Der Import ist fehlgeschlagen. Bitte versuche es erneut."
    )
    expect(importErrorText(null)).toBe("Unbekannter Fehler.")
    expect(importErrorText("")).toBe("Unbekannter Fehler.")
    expect(importErrorText("   ")).toBe("Unbekannter Fehler.")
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

  it("backs off exponentially after consecutive fetch failures", () => {
    // A persistent broken [id] endpoint must not retry at 1 Hz forever.
    expect(importPollInterval("labeling", 1)).toBe(2000)
    expect(importPollInterval("labeling", 2)).toBe(4000)
    expect(importPollInterval("labeling", 3)).toBe(8000)
    expect(importPollInterval("labeling", 4)).toBe(16000)
    expect(importPollInterval("labeling", 5)).toBe(30000)
    expect(importPollInterval("labeling", 500)).toBe(30000)
    // No data yet and a failure (first fetch failed) backs off the same way.
    expect(importPollInterval(undefined, 1)).toBe(2000)
    // Terminal/unknown statuses never poll, even while errors accumulate.
    expect(importPollInterval("completed", 3)).toBe(false)
    expect(importPollInterval("queued", 3)).toBe(false)
    // The first (successful) poll is still 1 Hz.
    expect(importPollInterval("labeling", 0)).toBe(1000)
  })
})

// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { createElement } from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import {
  ActiveImportProvider,
  useActiveImport,
  type ImportBatchState,
} from "@/components/active-import-provider"
import { ImportProgressPill } from "@/components/import-progress-pill"
import { renderWithQuery, stubFetch, stubLocalStorage } from "./helpers-dom"

const ACK_KEY = "geldlage.import.acknowledged"

function batch(overrides: Partial<ImportBatchState> = {}): ImportBatchState {
  return {
    id: "batch-1",
    fileName: "umsatz.csv",
    status: "labeling",
    error: null,
    rowsTotal: 10,
    rowsImported: 10,
    rowsDuplicate: 0,
    rowsUpdated: 0,
    labelsTotal: 10,
    labelsDone: 2,
    labelsFailed: 0,
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt: "2026-01-01T10:00:00.000Z",
    ...overrides,
  }
}

function marker(b: ImportBatchState): string {
  return `${b.id}:${b.status}:${b.updatedAt}`
}

function renderProvider() {
  return renderWithQuery(
    createElement(ActiveImportProvider, null, createElement(ImportProgressPill))
  )
}

beforeEach(() => {
  stubLocalStorage()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("import progress discovery", () => {
  it("restores the pill for an active batch on mount", async () => {
    const active = batch()
    stubFetch([
      {
        url: "/api/imports/current",
        json: { active, latestTerminal: null },
      },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderProvider()

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
  })

  it("shows nothing when no batch is active", async () => {
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: null },
      },
    ])

    renderProvider()

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("announces a failure that landed while the page was away, once", async () => {
    const success = vi.spyOn(toast, "success")
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ status: "failed", error: "parse failed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: failed },
      },
    ])

    const first = renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(success).not.toHaveBeenCalled()
    expect(localStorage.getItem(ACK_KEY)).toBe(marker(failed))

    first.unmount()
    renderProvider()

    // Second discovery sees the same acknowledged outcome and stays quiet.
    await waitFor(() =>
      expect(localStorage.getItem(ACK_KEY)).toBe(marker(failed))
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("does not replay an old success in a fresh browser", async () => {
    const success = vi.spyOn(toast, "success")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: completed },
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(localStorage.getItem(ACK_KEY)).toBe(marker(completed))
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("announces a completion missed after the browser has prior state", async () => {
    const success = vi.spyOn(toast, "success")
    localStorage.setItem(ACK_KEY, "previous:completed:2025-01-01T00:00:00.000Z")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: completed },
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(localStorage.getItem(ACK_KEY)).toBe(marker(completed))
  })

  it("still lets a locally started import show the pill", async () => {
    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("batch-2") },
        "start"
      )
    }

    const started = batch({ id: "batch-2", status: "importing" })
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: null },
      },
      { url: "/api/imports/batch-2", json: started },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    fireEvent.click(screen.getByText("start"))

    expect(
      await screen.findByText("Transaktionen werden gespeichert…")
    ).toBeInTheDocument()
  })

  it("does not resurrect a dismissed discovered batch", async () => {
    const active = batch()
    function Dismiss() {
      const { clearActive } = useActiveImport()
      return createElement("button", { onClick: clearActive }, "dismiss")
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: { active, latestTerminal: null },
      },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Dismiss),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()

    fireEvent.click(screen.getByText("dismiss"))

    await waitFor(() =>
      expect(
        screen.queryByText("Kategorien werden ermittelt…")
      ).not.toBeInTheDocument()
    )
  })

  it("announces consecutive failures from different batches", async () => {
    const failure = vi.spyOn(toast, "error")
    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("batch-1") },
          "start-1"
        ),
        createElement(
          "button",
          { onClick: () => startPolling("batch-2") },
          "start-2"
        )
      )
    }

    const first = batch({
      id: "batch-1",
      fileName: "first.csv",
      status: "failed",
      error: "first failed",
    })
    const second = batch({
      id: "batch-2",
      fileName: "second.csv",
      status: "failed",
      error: "second failed",
    })
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: { active: null, latestTerminal: null },
      },
      { url: "/api/imports/batch-1", json: first },
      { url: "/api/imports/batch-2", json: second },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    fireEvent.click(screen.getByText("start-1"))
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText("start-2"))
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(2))
    expect(
      failure.mock.calls.map(([, options]) => options?.description)
    ).toEqual(["first failed", "second failed"])
  })
})

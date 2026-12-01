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

const ACK_KEY_1 = "geldlage.import.acknowledged.1"
const ACK_KEY_2 = "geldlage.import.acknowledged.2"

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
  return `${b.status}:${b.updatedAt}`
}

interface StoredAcks {
  initialized: boolean
  batches: Record<string, string>
}

function storedAcks(key = ACK_KEY_1): StoredAcks | null {
  const raw = localStorage.getItem(key)
  return raw ? (JSON.parse(raw) as StoredAcks) : null
}

function seedAcks(key: string, overrides: Partial<StoredAcks> = {}) {
  localStorage.setItem(
    key,
    JSON.stringify({ initialized: true, batches: {}, ...overrides })
  )
}

function discovery(
  overrides: Partial<{
    userId: number
    active: ImportBatchState | null
    latestTerminal: ImportBatchState | null
  }> = {}
) {
  return { userId: 1, active: null, latestTerminal: null, ...overrides }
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("import progress discovery", () => {
  it("restores the pill for an active batch on mount", async () => {
    const active = batch()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active }),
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
        json: discovery(),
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
        json: discovery({ latestTerminal: failed }),
      },
    ])

    const first = renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(success).not.toHaveBeenCalled()
    expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))

    first.unmount()
    renderProvider()

    // Second discovery sees the same acknowledged outcome and stays quiet.
    await waitFor(() =>
      expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("does not replay an old success in a fresh browser", async () => {
    const success = vi.spyOn(toast, "success")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: completed }),
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("announces a completion missed after the browser has prior state", async () => {
    const success = vi.spyOn(toast, "success")
    seedAcks(ACK_KEY_1)
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: completed }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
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
        json: discovery(),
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
        json: discovery({ active }),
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
        json: discovery(),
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

  it("does not replay a newer terminal after an older batch is announced", async () => {
    const success = vi.spyOn(toast, "success")
    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("old-batch") },
        "start-old"
      )
    }

    seedAcks(ACK_KEY_1)
    const newer = batch({
      id: "new-batch",
      fileName: "new.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const older = batch({
      id: "old-batch",
      fileName: "old.csv",
      status: "completed",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: newer }),
        once: true,
      },
      { url: "/api/imports/old-batch", json: older },
    ])

    const first = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByText("start-old"))
    await waitFor(() => expect(success).toHaveBeenCalledTimes(2))

    // Both markers survive; the older batch must not clobber the newer one.
    const stored = storedAcks()
    expect(stored?.batches[newer.id]).toBe(marker(newer))
    expect(stored?.batches[older.id]).toBe(marker(older))

    first.unmount()

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: newer }),
      },
    ])
    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[newer.id]).toBe(marker(newer))
    )
    expect(success).toHaveBeenCalledTimes(2)
  })

  it("scopes acknowledgments per user", async () => {
    const success = vi.spyOn(toast, "success")
    // User 1 has already been seen in this browser.
    seedAcks(ACK_KEY_1)
    const completed = batch({ id: "user-2-batch", status: "completed" })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ userId: 2, latestTerminal: completed }),
      },
    ])

    renderProvider()

    // User 2 is a first visit in this browser: the old success is silently
    // acknowledged and stored under the per-user key, not the shared one.
    await waitFor(() => expect(localStorage.getItem(ACK_KEY_2)).not.toBeNull())
    expect(success).not.toHaveBeenCalled()
    expect(storedAcks(ACK_KEY_2)).toMatchObject({ initialized: true })
    expect(storedAcks(ACK_KEY_2)?.batches[completed.id]).toBe(marker(completed))
    // User 1's store is untouched.
    expect(storedAcks(ACK_KEY_1)).toMatchObject({ initialized: true })
  })

  it("persists an ack recorded before discovery resolves", async () => {
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ status: "failed", error: "boom" })
    // Returning browser: the ack store already exists.
    seedAcks(ACK_KEY_1)

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery(), gate },
      { url: "/api/imports/batch-1", json: failed },
    ])

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("batch-1") },
        "start"
      )
    }

    const first = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))

    // The ack was recorded while discovery was still pending (userId unknown).
    release()
    await waitFor(() =>
      expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))
    )

    // A reload finds the persistent marker and does not replay the toast.
    first.unmount()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: failed }),
      },
    ])
    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("announces a missed terminal even when a local import starts first", async () => {
    const failure = vi.spyOn(toast, "error")
    seedAcks(ACK_KEY_1)
    const prior = batch({
      id: "prior-batch",
      fileName: "prior.csv",
      status: "failed",
      error: "prior failure",
    })
    const local = batch({ id: "local-batch", status: "importing" })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ latestTerminal: prior }),
        gate,
      },
      { url: "/api/imports/local-batch", json: local },
    ])

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local-batch") },
        "start"
      )
    }

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(
        calls.some((c) => c.url.includes("/api/imports/local-batch"))
      ).toBe(true)
    )

    release()
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(failure.mock.calls[0]?.[1]?.description).toBe("prior failure")
  })
})

// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { createElement, useEffect, useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  ActiveImportProvider,
  useActiveImport,
} from "@/components/active-import-provider"
import type { ImportBatchRow } from "@/lib/contracts/imports"
import { ImportProgressPill } from "@/components/import-progress-pill"
import ImportsPage from "@/app/imports/page"
import LabelsPage from "@/app/labels/page"
import {
  emptyAckStore,
  isAcknowledged,
  isDismissedByEntry,
  markerStatus,
  mergeAckStores,
  readAckStore,
  readDismissed,
  removeAcknowledged,
  removeDismissed,
  withAcknowledged,
  writeAckStore,
  writeDismissed,
} from "@/lib/import/browser-store"
import {
  renderWithQuery,
  stubFetch,
  stubLocalStorage,
  stubMatchMedia,
  stubSessionStorage,
} from "./helpers-dom"

const STORAGE_ID_1 = "storage-1"
const STORAGE_ID_2 = "storage-2"
const ACK_KEY_1 = `geldlage.import.acknowledged.${STORAGE_ID_1}`
const ACK_KEY_2 = `geldlage.import.acknowledged.${STORAGE_ID_2}`
const DISMISSED_KEY_1 = `geldlage.import.dismissed.${STORAGE_ID_1}`
const REMOVED_KEY_1 = `geldlage.import.dismissed-removed.${STORAGE_ID_1}`

function batch(overrides: Partial<ImportBatchRow> = {}): ImportBatchRow {
  const status = overrides.status ?? "labeling"
  const updatedAt = overrides.updatedAt ?? "2026-01-01T10:00:00.000Z"
  return {
    id: "batch-1",
    userId: 1,
    fileName: "umsatz.csv",
    accountId: null,
    snapshotDate: null,
    snapshotAmountCents: null,
    status,
    error: null,
    rowsTotal: 10,
    rowsImported: 10,
    rowsDuplicate: 0,
    rowsUpdated: 0,
    labelsTotal: 10,
    labelsDone: status === "completed" ? 10 : 2,
    labelsFailed: 0,
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt,
    // The pipeline writes completedAt on completion; a failed/active fixture
    // leaves it unset unless a test models a re-pointed run explicitly.
    completedAt: status === "completed" ? updatedAt : null,
    ...overrides,
  }
}

function marker(b: ImportBatchRow): string {
  return `${b.status}:${b.updatedAt}`
}

interface StoredAcks {
  version: number
  batches: Record<string, string>
  ackedAt?: Record<string, number>
}

function storedAcks(key = ACK_KEY_1): StoredAcks | null {
  const raw = localStorage.getItem(key)
  return raw ? (JSON.parse(raw) as StoredAcks) : null
}

function seedAcks(key: string, overrides: Partial<StoredAcks> = {}) {
  localStorage.setItem(
    key,
    JSON.stringify({ version: 1, batches: {}, ...overrides })
  )
}

function memoryStorage() {
  const map = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, String(value)),
  }
  return { map, storage }
}

function throwingStorage(): Storage {
  const blocked = () => {
    throw new Error("storage blocked")
  }
  return {
    length: 0,
    clear: blocked,
    getItem: blocked,
    key: blocked,
    removeItem: blocked,
    setItem: blocked,
  }
}

/** Reads work (so an old copy exists) but writes throw (quota). */
function readableButUnwritableStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  const storage: Storage = {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: () => {
      throw new Error("quota exceeded")
    },
  }
  return { map, storage }
}

function discovery(
  overrides: Partial<{
    storageId: string
    active: ImportBatchRow | null
    recentOutcomes: ImportBatchRow[]
  }> = {}
) {
  return {
    storageId: STORAGE_ID_1,
    active: null,
    recentOutcomes: [],
    ...overrides,
  }
}

function renderProvider() {
  return renderWithQuery(
    createElement(ActiveImportProvider, null, createElement(ImportProgressPill))
  )
}

beforeEach(() => {
  stubLocalStorage()
  stubSessionStorage()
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
    expect(
      screen.getByRole("button", { name: /Import-Fortschritt ausblenden/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("progressbar", {
        name: "Kategorisierung im Import-Fortschritt",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("region", { name: "Import-Fortschritt" })
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Import umsatz.csv: Kategorien werden ermittelt…"
      )
    )
  })

  it("warns with missing-category and age context in a replayed completion toast", async () => {
    const success = vi.spyOn(toast, "success")
    const warning = vi.spyOn(toast, "warning")
    vi.spyOn(Date, "now").mockReturnValue(
      Date.parse("2026-01-01T12:00:00.000Z")
    )
    seedAcks(ACK_KEY_1)
    const completed = batch({
      status: "completed",
      labelsDone: 7,
      labelsFailed: 1,
    })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1))
    const description = warning.mock.calls[0]?.[1]?.description ?? ""
    expect(description).toContain("3 Zeilen ohne Kategorie")
    expect(description).toContain("vor 2 Std.")
    expect(success).not.toHaveBeenCalled()
  })

  it("publishes and clears its measured pill height", async () => {
    const active = batch()
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      height: 123,
    } as DOMRect)
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    const { unmount } = renderProvider()

    await screen.findByText("Kategorien werden ermittelt…")
    expect(
      document.documentElement.style.getPropertyValue("--import-pill-height")
    ).toBe("123px")

    unmount()
    expect(
      document.documentElement.style.getPropertyValue("--import-pill-height")
    ).toBe("")
  })

  it("does not rewrite the live status on counter-only polls", async () => {
    const active = batch({ id: "batch-1", status: "labeling", labelsDone: 2 })
    const advanced = batch({
      id: "batch-1",
      status: "labeling",
      labelsDone: 3,
    })
    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active, once: true },
      { url: "/api/imports/batch-1", json: advanced },
    ])

    renderProvider()
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Import umsatz.csv: Kategorien werden ermittelt…"
      )
    )

    const status = screen.getByRole("status")
    let mutations = 0
    const observer = new MutationObserver(() => {
      mutations++
    })
    observer.observe(status, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    // The next 1 Hz poll only advances labelsDone; wait for that response to
    // land (progress reads 3/10) before asserting it never rewrote the live
    // region, so a slow runner cannot make the test pass vacuously.
    await waitFor(
      () =>
        expect(
          screen.getByLabelText("Kategorisierung im Import-Fortschritt")
        ).toHaveAttribute("aria-valuetext", "3 von 10"),
      { timeout: 3000 }
    )
    expect(
      calls.filter((call) => call.url.endsWith("/api/imports/batch-1"))
    ).toHaveLength(2)
    observer.disconnect()
    expect(status.textContent).toBe(
      "Import umsatz.csv: Kategorien werden ermittelt…"
    )
    expect(mutations).toBe(0)
  })

  it("does not announce a terminal outcome through the live region", async () => {
    const success = vi.spyOn(toast, "success")
    const active = batch({ id: "discovered", status: "labeling" })
    const finished = batch({
      id: "discovered",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/discovered", json: finished },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    // The toast is the sole terminal announcement.
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""))
  })

  it("announces a terminal card through the live region when another tab already toasted it", async () => {
    const success = vi.spyOn(toast, "success")
    const active = batch({ id: "discovered", status: "labeling" })
    const finished = batch({
      id: "discovered",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    // Another tab already announced this completion and wrote the cross-tab
    // acknowledgment, so this tab must not toast it again.
    seedAcks(ACK_KEY_1, {
      batches: { discovered: `completed:${finished.updatedAt}` },
    })

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/discovered", json: finished },
    ])

    renderProvider()

    // The visible card still changes; its live region carries the terminal
    // state once so a screen-reader user in this tab is not left silent.
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Import umsatz.csv: Import abgeschlossen"
      )
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("does not repeat a cross-tab terminal announcement when the pill remounts", async () => {
    const active = batch({ id: "discovered", status: "labeling" })
    const finished = batch({
      id: "discovered",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    seedAcks(ACK_KEY_1, {
      batches: { discovered: `completed:${finished.updatedAt}` },
    })

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/discovered", json: finished },
    ])

    function TogglePill() {
      const [show, setShow] = useState(true)
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => setShow((value) => !value) },
          "toggle"
        ),
        show ? createElement(ImportProgressPill) : null
      )
    }

    renderWithQuery(
      createElement(ActiveImportProvider, null, createElement(TogglePill))
    )

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Import umsatz.csv: Import abgeschlossen"
      )
    )
    fireEvent.click(screen.getByText("toggle"))
    expect(
      screen.queryByRole("region", { name: "Import-Fortschritt" })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByText("toggle"))
    // The provider remembers the announcement, so the remounted pill does not
    // replay it (mobile dock open/close remounts exactly like this).
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""))
  })

  it("polls nothing for an unknown persisted status", async () => {
    const queued = batch({ id: "unknown", status: "queued" })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("unknown") },
        "start"
      )
    }

    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/unknown", json: queued },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    expect(
      await screen.findByText("Unbekannter Status (queued)")
    ).toBeInTheDocument()
    const unknownCalls = () =>
      calls.filter((call) => call.url.includes("/api/imports/unknown")).length
    expect(unknownCalls()).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 2100))
    expect(unknownCalls()).toBe(1)
  })

  it("does not persist an unknown-status hint dismissal", async () => {
    const queued = batch({ id: "unknown", status: "queued" })
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: queued }) },
      { url: "/api/imports/unknown", json: queued },
    ])

    renderProvider()

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Import-Hinweis ausblenden",
      })
    )
    await waitFor(() =>
      expect(
        screen.queryByText("Unbekannter Status (queued)")
      ).not.toBeInTheDocument()
    )
    // A hint has no completion epoch and is not pollable; hiding it must not
    // persist across reloads like a real active-run dismissal.
    expect(localStorage.getItem(DISMISSED_KEY_1)).toBeNull()
  })

  it("uses the singular duplicate count in the completion toast", async () => {
    const success = vi.spyOn(toast, "success")
    seedAcks(ACK_KEY_1)
    const completed = batch({ status: "completed", rowsDuplicate: 1 })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain(
      "10 neu, 1 Duplikat (umsatz.csv)"
    )
  })

  it("shows the localized persisted error on the failed pill", async () => {
    const failed = batch({
      id: "batch-1",
      status: "failed",
      error: "interrupted by server restart",
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("batch-1") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/batch-1", json: failed },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    expect(
      await screen.findByText(
        /Der Import wurde durch einen Serverneustart unterbrochen\./
      )
    ).toBeInTheDocument()
  })

  it("shows nothing when no batch is active", async () => {
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery(),
      },
    ])

    const { queryClient } = renderProvider()

    // Wait for the discovery payload itself, not just for the request to be
    // issued, so a late pill cannot slip past the assertion.
    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(discovery())
    )
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("treats a corrupt acknowledgment store as a first visit", async () => {
    const success = vi.spyOn(toast, "success")
    localStorage.setItem(ACK_KEY_1, "[]")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
    )
    // A structurally invalid store must not replay old completions as news.
    expect(success).not.toHaveBeenCalled()
  })

  it("treats a JSON object without a store shape as a first visit", async () => {
    const success = vi.spyOn(toast, "success")
    localStorage.setItem(ACK_KEY_1, "{}")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("names the history restore control with the batch file", async () => {
    const pending = batch({
      id: "pending",
      fileName: "pending.csv",
      status: "labeling",
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [pending] } },
    ])

    renderWithQuery(
      createElement(ActiveImportProvider, null, createElement(ImportsPage))
    )

    expect(
      await screen.findByRole("button", {
        name: "Fortschritt anzeigen: pending.csv",
      })
    ).toBeInTheDocument()
  })

  it("re-opens the pill from the history restore control", async () => {
    const active = batch({
      id: "pending",
      fileName: "pending.csv",
      status: "labeling",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/pending", json: active },
      { url: "/api/imports/history", json: { batches: [active] } },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(queryClient.getQueryData(["import", active.id])).toBeTruthy()
    )
    // The dismissal hides the pill (the in-page card may still show the
    // stage), so only the history row can bring the pill back.
    expect(
      screen.queryByRole("region", { name: "Import-Fortschritt" })
    ).not.toBeInTheDocument()
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Fortschritt anzeigen: pending.csv",
      })
    )

    expect(
      await screen.findByRole("region", { name: "Import-Fortschritt" })
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement?.id).toBe("import-progress-pill")
    )
    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? '{"entries":[]}'
      ) as { entries: Array<{ id: string }> }
      expect(store.entries.some((entry) => entry.id === active.id)).toBe(false)
    })
  })

  it("keeps focus on the dismiss control when the loading pill hydrates", async () => {
    const active = batch({ id: "local" })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/local", json: active, gate },
    ])

    renderWithQuery(
      createElement(
        "div",
        null,
        createElement("button", { id: "page-control" }, "page"),
        createElement(
          ActiveImportProvider,
          null,
          createElement(Starter),
          createElement(ImportProgressPill)
        )
      )
    )

    fireEvent.click(screen.getByText("start"))
    const loading = await screen.findByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    fireEvent.focusIn(loading, {
      relatedTarget: screen.getByText("page"),
    })
    release()
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toMatch(
        /Import-Fortschritt ausblenden/
      )
    )
    // The hydration handoff must not erase the page control the keyboard user
    // came from; dismissing now returns there, not to <main>.
    fireEvent.click(document.activeElement as HTMLElement)
    await waitFor(() => expect(document.activeElement?.id).toBe("page-control"))
  })

  it("does not restore focus to a hydrated loading pill after a deliberate blur", async () => {
    const active = batch({ id: "local" })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/local", json: active, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    const loading = await screen.findByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    loading.focus()
    act(() => loading.blur())
    expect(document.activeElement).toBe(document.body)
    release()
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).toBe(document.body))
  })

  it("returns focus when a cross-tab dismissal unmounts the pill", async () => {
    const active = batch()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderWithQuery(
      createElement(
        "div",
        null,
        createElement("button", { id: "page-control" }, "page"),
        createElement(
          ActiveImportProvider,
          null,
          createElement(ImportProgressPill)
        )
      )
    )

    const dismiss = await screen.findByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    const page = screen.getByText("page")
    dismiss.focus()
    fireEvent.focusIn(dismiss, { relatedTarget: page })
    // Another tab dismissed the same run; its localStorage write raises a
    // storage event, so this tab re-reads immediately even though the 1 Hz
    // query keeps returning structurally identical data.
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: DISMISSED_KEY_1 })
      )
    })
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: /Import-Fortschritt ausblenden/,
        })
      ).not.toBeInTheDocument()
    )
    await waitFor(() => expect(document.activeElement?.id).toBe("page-control"))
  })

  it("moves focus into the mobile dock instead of behind it when the pill unmounts", async () => {
    const dock = document.createElement("div")
    dock.setAttribute("data-slot", "agent-dock")
    const close = document.createElement("button")
    close.setAttribute("aria-label", "Chat schließen")
    dock.appendChild(close)
    document.body.appendChild(dock)
    stubMatchMedia(true)

    const active = batch()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    try {
      const { unmount } = renderProvider()
      const dismiss = await screen.findByRole("button", {
        name: /Import-Fortschritt ausblenden/,
      })
      dismiss.focus()
      await waitFor(() => expect(document.activeElement).toBe(dismiss))
      unmount()
      // The full-screen dock is now the only interactive surface; focus must
      // not land on a page control hidden behind it.
      await waitFor(() => expect(document.activeElement).toBe(close))
    } finally {
      dock.remove()
    }
  })

  it("re-shows a cross-tab dismissal without waiting for an unrelated render", async () => {
    const active = batch()
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: active.completedAt }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderProvider()

    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: /Import-Fortschritt ausblenden/,
        })
      ).not.toBeInTheDocument()
    )

    // The other tab's "Fortschritt anzeigen" clears the entry and writes the
    // removal tombstone; the storage event must reveal the still-active pill
    // here even though this tab's poll returns the same row.
    act(() => removeDismissed(STORAGE_ID_1, active.id))
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: DISMISSED_KEY_1 })
      )
    })

    expect(
      await screen.findByRole("button", {
        name: /Import-Fortschritt ausblenden/,
      })
    ).toBeInTheDocument()
  })

  it("resets a prior dismiss when the same pill node shows another batch", async () => {
    const discovered = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "labeling",
    })
    const local = batch({
      id: "local",
      fileName: "local.csv",
      status: "labeling",
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: discovered }) },
      { url: "/api/imports/discovered", json: discovered },
      { url: "/api/imports/local", json: local },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        "div",
        null,
        createElement("button", { id: "page-control" }, "page"),
        createElement(
          ActiveImportProvider,
          null,
          createElement(Starter),
          createElement(ImportProgressPill)
        )
      )
    )
    const page = screen.getByText("page")

    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("local.csv")).toBeInTheDocument()
    const localDismiss = screen.getByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    fireEvent.focusIn(localDismiss, { relatedTarget: page })
    fireEvent.click(localDismiss)
    expect(await screen.findByText("discovered.csv")).toBeInTheDocument()

    const discoveredDismiss = screen.getByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    fireEvent.focusIn(discoveredDismiss, { relatedTarget: page })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: Date.now() + 1,
        entries: [{ id: discovered.id, completedAt: null }],
      })
    )
    act(() => {
      queryClient.setQueryData(["import", discovered.id], {
        ...discovered,
        labelsDone: discovered.labelsDone + 1,
      })
    })
    await waitFor(() =>
      expect(
        screen.queryByText("Kategorien werden ermittelt…")
      ).not.toBeInTheDocument()
    )
    await waitFor(() => expect(document.activeElement?.id).toBe("page-control"))
  })

  it("does not steal focus back after a deliberate blur to the page", async () => {
    const active = batch({ status: "importing" })
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    const { queryClient } = renderProvider()

    const dismiss = await screen.findByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    dismiss.focus()
    expect(document.activeElement).toBe(dismiss)
    act(() => dismiss.blur())
    expect(document.activeElement).toBe(document.body)

    act(() => {
      queryClient.setQueryData(["import", "batch-1"], {
        ...active,
        status: "labeling",
      })
    })
    await waitFor(() =>
      expect(
        screen.getByText("Kategorien werden ermittelt…")
      ).toBeInTheDocument()
    )
    expect(document.activeElement).toBe(document.body)
  })

  it("shows a dismissible loading pill while a local batch row is fetched", async () => {
    const active = batch({ id: "local" })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/local", json: active, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    expect(
      await screen.findByText("Import-Fortschritt wird geladen…")
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /Import-Fortschritt ausblenden/ })
    ).toBeInTheDocument()

    release()
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
  })

  it("drops a discovered batch whose row vanished instead of leaving it active", async () => {
    const active = batch()

    function Probe() {
      const { activeBatchId } = useActiveImport()
      return createElement("span", null, activeBatchId ? "active" : "idle")
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      {
        url: "/api/imports/batch-1",
        status: 404,
        json: { error: "not_found" },
      },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Probe),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(queryClient.getQueryState(["import", active.id])?.data).toBeNull()
    )
    expect(await screen.findByText("idle")).toBeInTheDocument()
    expect(
      screen.queryByText("Import-Fortschritt wird geladen…")
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("keeps the bootstrap snapshot when the discovered status fetch errors", async () => {
    const active = batch({
      id: "discovered",
      fileName: "early.csv",
      status: "labeling",
    })

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/discovered", status: 500, json: {} },
    ])

    renderProvider()

    // The bootstrap row paints immediately; a failed first [id] fetch must
    // not replace it with the generic loading pill or blank the active card.
    expect(await screen.findByText("early.csv")).toBeInTheDocument()
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    expect(
      screen.queryByText("Import-Fortschritt wird geladen…")
    ).not.toBeInTheDocument()
  })

  it("persists a re-pointed epoch when a restored loading pill is dismissed", async () => {
    const rePointed = batch({
      id: "pending",
      fileName: "pending.csv",
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [rePointed] } },
      { url: "/api/imports/pending", json: rePointed, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    // The history row hands its row to showBatch as a placeholder, so the
    // pill is immediately actionable even while the query is still in flight.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Fortschritt anzeigen: pending.csv",
      })
    )
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Import-Fortschritt ausblenden/,
      })
    )

    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? '{"entries":[]}'
      ) as { entries: Array<{ id: string; completedAt: string | null }> }
      expect(store.entries.find((entry) => entry.id === rePointed.id)).toEqual({
        id: rePointed.id,
        completedAt: rePointed.completedAt,
      })
    })
    release()
  })

  it("does not offer a progress restore for an unknown non-pollable status", async () => {
    const queued = batch({
      id: "queued",
      fileName: "queued.csv",
      status: "queued",
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [queued] } },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    // The raw status stays visible in history, but "Fortschritt anzeigen"
    // would promise progress for a row this build cannot poll. The German hint
    // is still reachable after reload, without needing an active pill/card.
    expect(await screen.findByText("queued")).toBeInTheDocument()
    expect(
      await screen.findByText(
        "Dieser Import-Status wird von dieser Version nicht unterstützt."
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: "Fortschritt anzeigen: queued.csv",
      })
    ).not.toBeInTheDocument()
  })

  it("shows the unsupported-status hint in the active card too", async () => {
    const queued = batch({
      id: "unknown",
      fileName: "unknown.csv",
      status: "queued",
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: queued }) },
      { url: "/api/imports/unknown", json: queued },
      { url: "/api/imports/history", json: { batches: [queued] } },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findAllByText("Unbekannter Status (queued)")
    ).toHaveLength(2)
    expect(
      screen.getAllByText(
        "Dieser Import-Status wird von dieser Version nicht unterstützt."
      )
    ).toHaveLength(3)
  })

  it("shows a label-only re-run without replaying the original import counts", async () => {
    // completedAt non-null while still labeling = label deletion / rule apply /
    // retry re-pointed an already-completed import. The original import counts
    // are not the current story, and the row bar would be a misleading 100 %.
    const rerun = batch({
      status: "labeling",
      completedAt: "2026-01-01T09:00:00.000Z",
      labelsDone: 2,
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: rerun }) },
      { url: "/api/imports/batch-1", json: rerun },
      { url: "/api/imports/history", json: { batches: [rerun] } },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    // The card description and the floating pill badge carry the long re-run
    // copy; the card/history badges stay short so the filename keeps its room.
    expect(
      await screen.findAllByText("Kategorien werden erneut ermittelt…")
    ).toHaveLength(2)
    expect(screen.queryByText(/10 Zeilen/)).not.toBeInTheDocument()
    expect(
      screen.queryByRole("progressbar", {
        name: "Zeilen in der Import-Karte",
      })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("progressbar", {
        name: "Kategorisierung in der Import-Karte",
      })
    ).toBeInTheDocument()
  })

  it("refreshes the history as soon as a completion is announced", async () => {
    const success = vi.spyOn(toast, "success")
    const active = batch({
      status: "labeling",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })
    const completed = batch({
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active, once: true },
      { url: "/api/imports/batch-1", json: completed },
      { url: "/api/imports/history", json: { batches: [active] } },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(
        calls.filter((call) => call.url.includes("/api/imports/history"))
      ).toHaveLength(1)
    )
    await screen.findAllByText("Kategorien werden ermittelt…")
    void queryClient.invalidateQueries({ queryKey: ["import", "batch-1"] })
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    // The terminal invalidation must refetch history immediately instead of
    // leaving a stale "Kategorisierung" row with a bogus restore control.
    await waitFor(() =>
      expect(
        calls.filter((call) => call.url.includes("/api/imports/history"))
      ).toHaveLength(2)
    )
  })

  it("shows a retryable error instead of an empty history after a fetch failure", async () => {
    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", status: 500, json: {}, once: true },
      { url: "/api/imports/history", json: { batches: [] } },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Der Import-Verlauf konnte nicht geladen werden.")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }))
    expect(await screen.findByText("Noch keine Imports.")).toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement?.id).toBe("import-history-title")
    )
    expect(
      calls.filter((call) => call.url.includes("/api/imports/history"))
    ).toHaveLength(2)
  })

  it("does not show a stale error line under a completed history row", async () => {
    const completed = batch({
      id: "done",
      status: "completed",
      error: "legacy failure",
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [completed] } },
    ])

    renderWithQuery(
      createElement(ActiveImportProvider, null, createElement(ImportsPage))
    )

    expect(await screen.findByText("Abgeschlossen")).toBeInTheDocument()
    expect(
      screen.queryByText(
        "Der Import ist fehlgeschlagen. Bitte versuche es erneut."
      )
    ).not.toBeInTheDocument()
  })

  it("does not steal focus back when the user leaves the history retry", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", status: 500, json: {}, once: true },
      { url: "/api/imports/history", json: { batches: [] }, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    const retry = await screen.findByRole("button", {
      name: "Erneut versuchen",
    })
    retry.focus()
    fireEvent.click(retry)
    act(() => retry.blur())
    expect(document.activeElement).toBe(document.body)
    release()
    expect(await screen.findByText("Noch keine Imports.")).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).toBe(document.body))
  })

  it("focuses the history heading when the user returns to the retry button", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", status: 500, json: {}, once: true },
      { url: "/api/imports/history", json: { batches: [] }, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    const retry = await screen.findByRole("button", {
      name: "Erneut versuchen",
    })
    retry.focus()
    fireEvent.click(retry)
    act(() => retry.blur())
    retry.focus()
    release()
    expect(await screen.findByText("Noch keine Imports.")).toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement?.id).toBe("import-history-title")
    )
  })

  it("shows a retryable banner over cached history when a refetch fails", async () => {
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [] }, once: true },
      { url: "/api/imports/history", status: 500, json: {} },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    expect(await screen.findByText("Noch keine Imports.")).toBeInTheDocument()
    void queryClient.invalidateQueries({ queryKey: ["imports"] })
    expect(
      await screen.findByText(
        "Der Import-Verlauf konnte nicht aktualisiert werden."
      )
    ).toBeInTheDocument()
    // The cached (empty) history stays visible rather than masquerading as a
    // fresh, successfully loaded empty history.
    expect(screen.getByText("Noch keine Imports.")).toBeInTheDocument()
  })

  it("keeps the retry failure copy German and hides the raw error", async () => {
    const error = vi.spyOn(toast, "error")
    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/history", json: { batches: [] } },
      {
        url: "/api/labels/retry",
        method: "POST",
        status: 500,
        json: { error: "retry_failed", message: "SQLITE_BUSY: locked" },
      },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportsPage),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Kategorisierung erneut versuchen",
      })
    )
    await waitFor(() => expect(error).toHaveBeenCalled())
    expect(error.mock.calls.at(-1)?.[1]).toMatchObject({
      description: "Bitte versuche es erneut.",
    })
  })

  it("treats a corrupt dismissal store as no dismissals", async () => {
    const active = batch()
    localStorage.setItem(DISMISSED_KEY_1, "{not json")
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderProvider()

    // The unreadable store must not crash the provider nor hide a live batch.
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
  })

  it("announces a failure that landed while the page was away, once", async () => {
    const success = vi.spyOn(toast, "success")
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ status: "failed", error: "parse failed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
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

  it("silently acknowledges an old completion on a fresh browser", async () => {
    const success = vi.spyOn(toast, "success")
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("surfaces a completed first visit whose rows still need a category", async () => {
    const warning = vi.spyOn(toast, "warning")
    const success = vi.spyOn(toast, "success")
    const completed = batch({
      status: "completed",
      labelsTotal: 10,
      labelsDone: 7,
      labelsFailed: 1,
    })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1))
    expect(warning.mock.calls[0]?.[0]).toBe("Import abgeschlossen")
    expect(warning.mock.calls[0]?.[1]?.description).toContain(
      "3 Zeilen ohne Kategorie, davon 1 fehlgeschlagen"
    )
    expect(success).not.toHaveBeenCalled()
    expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
  })

  it("surfaces only the newest failure when it is the newest outcome", async () => {
    const success = vi.spyOn(toast, "success")
    const failure = vi.spyOn(toast, "error")
    const oldSuccess = batch({
      id: "old-success",
      status: "completed",
      updatedAt: "2026-01-01T09:00:00.000Z",
    })
    const oldFailure = batch({
      id: "old-failure",
      fileName: "old-failure.csv",
      status: "failed",
      error: "older failure",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })
    const newFailure = batch({
      id: "new-failure",
      fileName: "new-failure.csv",
      status: "failed",
      error: "newer failure",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({
          recentOutcomes: [newFailure, oldFailure, oldSuccess],
        }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(failure.mock.calls[0]?.[1]?.description).toContain(
      "Der Import ist fehlgeschlagen"
    )
    expect(failure.mock.calls[0]?.[1]?.description).toContain("new-failure.csv")
    expect(success).not.toHaveBeenCalled()
    expect(storedAcks()?.batches[oldSuccess.id]).toBe(marker(oldSuccess))
    expect(storedAcks()?.batches[oldFailure.id]).toBe(marker(oldFailure))
    expect(storedAcks()?.batches[newFailure.id]).toBe(marker(newFailure))
  })

  it("does not surface an older failure when the newest outcome succeeded", async () => {
    const success = vi.spyOn(toast, "success")
    const failure = vi.spyOn(toast, "error")
    const oldFailure = batch({
      id: "old-failure",
      status: "failed",
      error: "older failure",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })
    const newSuccess = batch({
      id: "new-success",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [newSuccess, oldFailure] }),
      },
    ])

    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[newSuccess.id]).toBe(marker(newSuccess))
    )
    expect(failure).not.toHaveBeenCalled()
    expect(success).not.toHaveBeenCalled()
    expect(storedAcks()?.batches[oldFailure.id]).toBe(marker(oldFailure))
  })

  it("announces a completion missed after the browser has prior state", async () => {
    const success = vi.spyOn(toast, "success")
    seedAcks(ACK_KEY_1)
    const completed = batch({ status: "completed" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [completed] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
  })

  it("announces several missed outcomes oldest first", async () => {
    const success = vi.spyOn(toast, "success")
    seedAcks(ACK_KEY_1)
    const older = batch({
      id: "older",
      fileName: "older.csv",
      status: "completed",
      updatedAt: "2026-01-01T09:00:00.000Z",
    })
    const newer = batch({
      id: "newer",
      fileName: "newer.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [newer, older] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(2))
    const descriptions = success.mock.calls.map(
      ([, options]) => options?.description
    )
    expect(descriptions[0]).toContain("10 neu, 0 Duplikate (older.csv)")
    expect(descriptions[1]).toContain("10 neu, 0 Duplikate (newer.csv)")
    expect(storedAcks()?.batches[older.id]).toBe(marker(older))
    expect(storedAcks()?.batches[newer.id]).toBe(marker(newer))
  })

  it("announces a local completion that lands in the first-visit bootstrap snapshot", async () => {
    const success = vi.spyOn(toast, "success")
    const local = batch({ id: "local", status: "completed" })
    let releaseCurrent!: () => void
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    let releaseLocal!: () => void
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [local] }),
        gate: currentGate,
      },
      { url: "/api/imports/local", json: local, gate: localGate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    // The upload starts while the bootstrap is still in flight; it can finish
    // before the response, so the local batch appears in recentOutcomes.
    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(
        calls.some((call) => call.url.includes("/api/imports/local"))
      ).toBe(true)
    )
    releaseCurrent()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    releaseLocal()
    await waitFor(() =>
      expect(storedAcks()?.batches[local.id]).toBe(marker(local))
    )
    expect(success).toHaveBeenCalledTimes(1)
    // The toast was shown in this tab, so the later discovery/terminal
    // acknowledgment must not repeat it through the live region.
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""))
  })

  it("announces a local completion started in the same commit as discovery", async () => {
    const success = vi.spyOn(toast, "success")
    const local = batch({ id: "local", status: "completed" })

    function AutoStarter() {
      const { startPolling } = useActiveImport()
      // Observe the bootstrap cache without issuing a second request, so this
      // child effect can start the local batch in the same commit that makes
      // the discovery payload available.
      const { data } = useQuery({
        queryKey: ["import-current"],
        queryFn: async () => null,
        enabled: false,
      })
      useEffect(() => {
        if (data) startPolling("local")
      }, [data, startPolling])
      return null
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [local] }),
      },
      { url: "/api/imports/local", json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(AutoStarter),
        createElement(ImportProgressPill)
      )
    )

    // Without the synchronous observed-id mirror, discovery sees the old
    // (empty) state, silently acks this terminal as first-visit history, and
    // the later per-batch poll is suppressed by that marker.
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("umsatz.csv")
    await waitFor(() =>
      expect(storedAcks()?.batches[local.id]).toBe(marker(local))
    )
  })

  it("announces a local completion when the upload 202 arrives after the bootstrap", async () => {
    const success = vi.spyOn(toast, "success")
    const local = batch({ id: "local", status: "completed" })
    let releaseLocal!: () => void
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [local] }),
      },
      { url: "/api/imports/local", json: local, gate: localGate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    // First visit silently acks the snapshot outcome as history...
    await waitFor(() =>
      expect(storedAcks()?.batches[local.id]).toBe(marker(local))
    )
    // ...then the delayed upload 202 starts the local batch. It is this tab's
    // import, so its completion must still be announced.
    fireEvent.click(screen.getByText("start"))
    releaseLocal()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
  })

  it("announces a delayed local 202 when the local ack copy is quota-frozen", async () => {
    const success = vi.spyOn(toast, "success")
    const local = batch({ id: "local", status: "completed" })
    let releaseLocal!: () => void
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [local] }),
      },
      { url: "/api/imports/local", json: local, gate: localGate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    // First visit silently acks the snapshot outcome as history...
    await waitFor(() =>
      expect(storedAcks()?.batches[local.id]).toBe(marker(local))
    )
    // ...then localStorage hits its quota, so the local copy still carries the
    // marker and cannot accept the removal; only sessionStorage can. The
    // stale local marker must not resurrect the ack and suppress the toast.
    const frozen = localStorage.getItem(ACK_KEY_1)
    if (frozen === null) throw new Error("expected a persisted ack")
    vi.stubGlobal(
      "localStorage",
      readableButUnwritableStorage({
        [ACK_KEY_1]: frozen,
      }).storage
    )

    fireEvent.click(screen.getByText("start"))
    releaseLocal()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
  })

  it("does not delete another tab's newer ack for a delayed local 202", async () => {
    const success = vi.spyOn(toast, "success")
    const snapshot = batch({ id: "local", status: "completed" })
    const newer = batch({
      id: "local",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T12:00:00.000Z",
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [snapshot] }),
      },
      { url: "/api/imports/local", json: newer },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()?.batches[snapshot.id]).toBe(marker(snapshot))
    )
    // Another tab advanced the same batch to a newer completion after the
    // bootstrap snapshot. The delayed 202 must not delete that marker.
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: Date.now() + 1,
        batches: { [newer.id]: marker(newer) },
      })
    )
    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(storedAcks()?.batches[newer.id]).toBe(marker(newer))
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("announces an older failure while a newer import is active", async () => {
    const failure = vi.spyOn(toast, "error")
    const older = batch({
      id: "older-failed",
      fileName: "older.csv",
      status: "failed",
      error: "older failed",
      updatedAt: "2026-01-01T09:00:00.000Z",
    })
    const active = batch({ id: "newer-labeling", status: "labeling" })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active, recentOutcomes: [older] }),
      },
      { url: "/api/imports/newer-labeling", json: active },
    ])

    const first = renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(failure.mock.calls[0]?.[1]?.description).toContain(
      "Der Import ist fehlgeschlagen"
    )
    expect(failure.mock.calls[0]?.[1]?.description).toContain("older.csv")
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    expect(storedAcks()?.batches[older.id]).toBe(marker(older))

    // A reload sees the same acknowledged outcome and the pill is restored.
    first.unmount()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active, recentOutcomes: [older] }),
      },
      { url: "/api/imports/newer-labeling", json: active },
    ])
    renderProvider()

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    expect(failure).toHaveBeenCalledTimes(1)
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

  it("falls back to the discovered batch when a local batch is gone", async () => {
    const active = batch()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("missing") },
        "start"
      )
    }

    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
      {
        url: "/api/imports/missing",
        status: 404,
        json: { error: "not_found" },
        gate,
      },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(
        screen.queryByText("Kategorien werden ermittelt…")
      ).not.toBeInTheDocument()
    )

    release()
    // The vanished local row must not blank the still-running discovered pill.
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()

    // A 404 is terminal for that id: no 1 Hz loop against a missing row.
    const missingCalls = () =>
      calls.filter((call) => call.url.includes("/api/imports/missing")).length
    expect(missingCalls()).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 2100))
    expect(missingCalls()).toBe(1)
  })

  it("keeps the local loading pill over a discovered batch when its first fetch errors", async () => {
    const active = batch()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("broken") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
      {
        url: "/api/imports/broken",
        status: 500,
        json: { error: "internal_error" },
        gate,
      },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByText("start"))
    expect(
      await screen.findByText("Import-Fortschritt wird geladen…")
    ).toBeInTheDocument()

    release()
    // The user's just-started import must not silently hand the pill to the
    // older discovered batch when its status request fails.
    await waitFor(() =>
      expect(
        screen.getByText("Import-Fortschritt wird geladen…")
      ).toBeInTheDocument()
    )
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("keeps a locally started pill when the first status fetch fails", async () => {
    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("broken") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/broken", status: 500, json: {} },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    // No discovered fallback exists: the user just started this import, so
    // keep the loading pill (and its retry loop) instead of vanishing.
    expect(
      await screen.findByText("Import-Fortschritt wird geladen…")
    ).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(
      screen.getByText("Import-Fortschritt wird geladen…")
    ).toBeInTheDocument()
  })

  it("keeps the local pill when a refetch fails after data arrived", async () => {
    const discovered = batch({ id: "discovered", fileName: "other.csv" })
    const local = batch({ id: "local", fileName: "local.csv" })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: discovered }) },
      { url: "/api/imports/discovered", json: discovered },
      // First poll succeeds; later refetches hit a transient server blip.
      { url: "/api/imports/local", json: local, once: true },
      { url: "/api/imports/local", status: 500 },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    expect(await screen.findByText("other.csv")).toBeInTheDocument()
    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("local.csv")).toBeInTheDocument()

    await queryClient.refetchQueries({ queryKey: ["import", "local"] })
    await waitFor(() =>
      expect(queryClient.getQueryState(["import", "local"])?.status).toBe(
        "error"
      )
    )
    // A failed background refetch must not blank the last good row or hand
    // the pill to the discovered batch.
    await waitFor(() =>
      expect(screen.getByText("local.csv")).toBeInTheDocument()
    )
    expect(screen.queryByText("other.csv")).not.toBeInTheDocument()
  })

  it("does not resurrect a dismissed discovered batch after a remount", async () => {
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

    const first = renderWithQuery(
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

    first.unmount()
    // Make the second mount wait for its own discovery effect, including the
    // persisted-dismissal restore, instead of passing on the initial empty
    // render.
    localStorage.removeItem(ACK_KEY_1)
    // writeStorage mirrors the store to sessionStorage too; drop both so the
    // second mount really starts as a fresh browser.
    sessionStorage.removeItem(ACK_KEY_1)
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

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("does not persist a terminal-card dismissal across a re-point", async () => {
    const completed = batch({ id: "batch-1", status: "completed" })
    const rePointed = batch({
      id: "batch-1",
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("batch-1") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/batch-1", json: completed },
    ])

    const first = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("Import abgeschlossen")).toBeInTheDocument()
    fireEvent.click(screen.getByText("dismiss"))
    await waitFor(() =>
      expect(screen.queryByText("Import abgeschlossen")).not.toBeInTheDocument()
    )

    // A terminal dismissal is session-only; only a re-point makes it active.
    const raw = localStorage.getItem(DISMISSED_KEY_1)
    expect(
      raw ? (JSON.parse(raw) as { entries: unknown[] }).entries : []
    ).toEqual([])

    // A reload that discovers the re-pointed run must show it again.
    first.unmount()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: rePointed }) },
      { url: "/api/imports/batch-1", json: rePointed },
    ])
    renderProvider()

    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
  })

  it("never renders a persisted dismissed batch, not even for one frame", async () => {
    const active = batch()
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    const seen: Array<string | undefined> = []
    function Probe() {
      const { batch: visible } = useActiveImport()
      seen.push(visible?.id)
      return null
    }

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Probe),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(
        discovery({ active })
      )
    )
    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )

    expect(seen).not.toContain(active.id)
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("keeps a newer dismissal epoch written by another tab", () => {
    const newerEpoch = "2026-01-01T11:00:00.000Z"
    const staleEpoch = "2026-01-01T10:00:00.000Z"
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: "batch-1", completedAt: newerEpoch }],
      })
    )

    // This tab still has a stale epoch for the same batch (e.g. it missed the
    // intervening completion); its dismissal must not clobber the newer one
    // another tab persisted.
    writeDismissed(STORAGE_ID_1, [{ id: "batch-1", completedAt: staleEpoch }])

    const store = JSON.parse(
      localStorage.getItem(DISMISSED_KEY_1) ?? '{"entries":[]}'
    ) as { entries: Array<{ id: string; completedAt: string | null }> }
    expect(store.entries.find((entry) => entry.id === "batch-1")).toEqual({
      id: "batch-1",
      completedAt: newerEpoch,
    })
  })

  it("suppresses an older failure when a newer outcome was already acked on a first visit", async () => {
    const failure = vi.spyOn(toast, "error")
    const success = vi.spyOn(toast, "success")
    const localCompleted = batch({ id: "local", status: "completed" })
    const olderFailure = batch({
      id: "older-failure",
      status: "failed",
      error: "older failure",
      updatedAt: "2026-01-01T09:00:00.000Z",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({
          recentOutcomes: [localCompleted, olderFailure],
        }),
        gate,
      },
      { url: "/api/imports/local", json: localCompleted },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))

    release()
    await waitFor(() =>
      expect(storedAcks()?.batches[olderFailure.id]).toBe(marker(olderFailure))
    )
    // The locally acked completion is still the newest outcome, so the older
    // failure is not replayed as first-visit news.
    expect(failure).not.toHaveBeenCalled()
  })

  it("does not replay an older failure over a newer in-memory completion outside the bootstrap window", async () => {
    const failure = vi.spyOn(toast, "error")
    const success = vi.spyOn(toast, "success")
    const localCompleted = batch({
      id: "local",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const olderFailure = batch({
      id: "older-failure",
      status: "failed",
      error: "older failure",
      updatedAt: "2026-01-01T09:00:00.000Z",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        // The bootstrap request was sent before the local import finished, so
        // its snapshot only contains the older failure.
        json: discovery({ recentOutcomes: [olderFailure] }),
        gate,
      },
      { url: "/api/imports/local", json: localCompleted },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))

    release()
    await waitFor(() =>
      expect(storedAcks()?.batches[olderFailure.id]).toBe(marker(olderFailure))
    )
    expect(storedAcks()?.batches[localCompleted.id]).toBe(
      marker(localCompleted)
    )
    expect(failure).not.toHaveBeenCalled()
  })

  it("keeps a dismissed re-pointed labeling run hidden until it completes again", async () => {
    // Label deletion flips a completed batch back to labeling but keeps its
    // completedAt; a dismissal recorded for that run must keep covering it.
    const rePointed = batch({
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: rePointed.id,
            completedAt: "2026-01-01T11:00:00.000Z",
          },
        ],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: rePointed }) },
      { url: "/api/imports/batch-1", json: rePointed },
    ])

    const { queryClient } = renderProvider()

    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(
        discovery({ active: rePointed })
      )
    )
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("resumes polling and announces again after a terminal batch is re-pointed", async () => {
    const success = vi.spyOn(toast, "success")
    const labeling = batch({ status: "labeling" })
    const completed = batch({
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const rePointed = batch({
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const completedAgain = batch({
      status: "completed",
      updatedAt: "2026-01-01T13:00:00.000Z",
      completedAt: "2026-01-01T13:00:00.000Z",
    })
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: labeling }) },
      { url: "/api/imports/batch-1", json: completed, once: true },
      { url: "/api/imports/batch-1", json: rePointed, once: true },
      { url: "/api/imports/batch-1", json: completedAgain },
    ])

    const { queryClient } = renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    // The terminal query stopped polling; a label deletion/rule apply makes
    // the labels page invalidate `["import"]`, which must resume the poll and
    // announce the next completion as a new run.
    void queryClient.invalidateQueries({ queryKey: ["import", "batch-1"] })

    await waitFor(() => expect(success).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    })
    expect(success.mock.calls[1]?.[0]).toBe("Kategorisierung abgeschlossen")
    expect(success.mock.calls[1]?.[1]?.description).toContain("umsatz.csv")
    expect(success.mock.calls[1]?.[1]?.description).not.toContain("10 neu")
    expect(storedAcks()?.batches["batch-1"]).toBe(marker(completedAgain))
    expect(
      screen.getByText("Kategorisierung abgeschlossen")
    ).toBeInTheDocument()
    expect(screen.queryByText(/10 neu/)).not.toBeInTheDocument()
  })

  it("announces a re-categorization missed while the page was closed", async () => {
    const success = vi.spyOn(toast, "success")
    const first = batch({
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const second = batch({
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    seedAcks(ACK_KEY_1, { batches: { [first.id]: marker(first) } })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [second] }),
      },
    ])

    renderProvider()

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[0]).toBe("Kategorisierung abgeschlossen")
    expect(success.mock.calls[0]?.[1]?.description).not.toContain("10 neu")
  })

  it("announces a re-completion when polling skips the labeling snapshot", async () => {
    const success = vi.spyOn(toast, "success")
    const first = batch({
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const second = batch({
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T12:00:00.000Z",
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("batch-1") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/batch-1", json: first, once: true },
      { url: "/api/imports/batch-1", json: second },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))

    // A re-point + re-completion that lands between two polls returns
    // completed→completed with a newer updatedAt; it must still announce.
    void queryClient.invalidateQueries({ queryKey: ["import", "batch-1"] })
    await waitFor(() => expect(success).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    })
    expect(storedAcks()?.batches["batch-1"]).toBe(marker(second))
  })

  it("invalidates and refetches the import from the real labels delete flow", async () => {
    // Start with a terminal first response so the query stops polling; only
    // the labels page's invalidation can produce the second (labeling) call.
    const snapshot = batch({ id: "batch-1", status: "labeling" })
    const terminal = batch({
      id: "batch-1",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const rePointed = batch({
      id: "batch-1",
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery({ active: snapshot }) },
      { url: "/api/imports/batch-1", json: terminal, once: true },
      { url: "/api/imports/batch-1", json: rePointed },
      {
        url: "/api/labels",
        json: {
          labels: [
            {
              id: 1,
              name: "Miete",
              origin: "manual",
              usageCount: 1,
              color: null,
              ruleCount: 0,
            },
          ],
        },
      },
      { url: "/api/labels/1", method: "DELETE", json: { affected: 1 } },
    ])
    const batchCalls = () =>
      calls.filter((call) => call.url.includes("/api/imports/batch-1")).length

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(LabelsPage),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(queryClient.getQueryData(["import", "batch-1"])).toMatchObject({
        status: "completed",
      })
    )
    expect(batchCalls()).toBe(1)

    fireEvent.click(
      await screen.findByRole("button", { name: "Label Miete löschen" })
    )
    fireEvent.click(await screen.findByRole("button", { name: "Löschen" }))

    // invalidateAll(["import"]/["imports"]) must refetch the stopped terminal
    // query from the labels page itself, not only from a manual test call.
    await waitFor(() => expect(batchCalls()).toBeGreaterThan(1))
    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
  })

  it("hides a stale discovered snapshot behind a newer persisted dismissal", async () => {
    const stale = batch({
      status: "labeling",
      completedAt: "2026-01-01T10:00:00.000Z",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: stale.id, completedAt: "2026-01-01T11:00:00.000Z" }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: stale }) },
      { url: "/api/imports/batch-1", json: stale },
    ])

    const { queryClient } = renderProvider()

    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(
        discovery({ active: stale })
      )
    )
    // The bootstrap snapshot predates the run another tab dismissed; a stale
    // tab must not resurrect it.
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("shows a live run that advanced past a persisted dismissal", async () => {
    const snapshot = batch({
      status: "labeling",
      completedAt: "2026-01-01T10:00:00.000Z",
    })
    const live = batch({
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: snapshot.id, completedAt: "2026-01-01T10:00:00.000Z" }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: snapshot }) },
      { url: "/api/imports/batch-1", json: live },
    ])

    renderProvider()

    // The dismissal covered the snapshot's run; the live row completed again
    // (a new epoch), so this run shows.
    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
  })

  it("hides a locally started batch another tab dismissed for the same run", async () => {
    const local = batch({ id: "local" })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: local.id, completedAt: null }],
      })
    )

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/local", json: local },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(queryClient.getQueryData(["import", local.id])).toEqual(local)
    )
    expect(screen.queryByText("umsatz.csv")).not.toBeInTheDocument()
  })

  it("does not announce a stale terminal when a newer marker is already persisted", async () => {
    const success = vi.spyOn(toast, "success")
    seedAcks(ACK_KEY_1, {
      batches: { "batch-1": "completed:2026-01-01T12:00:00.000Z" },
    })
    const stale = batch({
      id: "batch-1",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling(stale.id) },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/batch-1", json: stale },
    ])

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
      expect(screen.getByText("Import abgeschlossen")).toBeInTheDocument()
    )
    expect(success).not.toHaveBeenCalled()
  })

  it("shows a batch again when a newer run follows an older dismissal", async () => {
    const active = batch({
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: "2026-01-01T10:00:00.000Z" }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderProvider()

    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
  })

  it("keeps a dismissed active batch hidden across stage progress", async () => {
    // A dismissal is tied to the completion epoch, not the row-write clock:
    // parsing → importing updates `updatedAt` but must not resurface the pill.
    const active = batch({
      status: "importing",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    const { queryClient } = renderProvider()

    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(
        discovery({ active })
      )
    )
    expect(
      screen.queryByText("Transaktionen werden gespeichert…")
    ).not.toBeInTheDocument()
  })

  it("keeps polling a dismissed active batch and still announces completion", async () => {
    const success = vi.spyOn(toast, "success")
    const active = batch({ id: "batch-1", status: "labeling" })
    const completed = batch({
      id: "batch-1",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Dismiss() {
      const { clearActive } = useActiveImport()
      return createElement("button", { onClick: clearActive }, "dismiss")
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active }),
      },
      { url: "/api/imports/batch-1", json: completed, gate },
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

    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("umsatz.csv")
    expect(screen.queryByText("umsatz.csv")).not.toBeInTheDocument()
  })

  it("keeps polling a dismissed locally started batch and still announces completion", async () => {
    const success = vi.spyOn(toast, "success")
    vi.spyOn(Date, "now").mockReturnValue(
      Date.parse("2026-01-01T12:00:00.000Z")
    )
    const completed = batch({
      id: "local",
      fileName: "local.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("local") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/local", json: completed, gate },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    fireEvent.click(screen.getByText("dismiss"))

    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("local.csv")
    // A completion surfaced by a (possibly resumed) poll still gets its age.
    expect(success.mock.calls[0]?.[1]?.description).toContain("vor 1 Std.")
    expect(screen.queryByText("local.csv")).not.toBeInTheDocument()
  })

  it("focuses the history restore control after hiding the active pill", async () => {
    const active = batch()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
      { url: "/api/imports/history", json: { batches: [active] } },
    ])

    renderWithQuery(
      createElement(
        "main",
        { tabIndex: -1 },
        createElement(
          ActiveImportProvider,
          null,
          createElement(ImportsPage),
          createElement(ImportProgressPill)
        )
      )
    )

    await screen.findByRole("region", { name: "Import-Fortschritt" })
    fireEvent.click(
      screen.getByRole("button", { name: /Import-Fortschritt ausblenden/ })
    )
    // The row's restore control is the nearest equivalent of the hidden pill,
    // and it exists as soon as the active id clears. This pins the ADR claim
    // that hide never strands focus on <body> when a restore row is present.
    await waitFor(() =>
      expect(document.activeElement?.id).toBe("import-restore-batch-1")
    )
    expect(
      screen.getByRole("button", { name: "Fortschritt anzeigen: umsatz.csv" })
    ).toBeInTheDocument()
  })

  it("returns keyboard focus to the control that preceded the pill", async () => {
    const active = batch()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderWithQuery(
      createElement(
        "div",
        null,
        createElement("button", { id: "page-control" }, "page"),
        createElement(
          ActiveImportProvider,
          null,
          createElement(ImportProgressPill)
        )
      )
    )

    const dismiss = await screen.findByRole("button", {
      name: /Import-Fortschritt ausblenden/,
    })
    const page = screen.getByText("page")
    fireEvent.focusIn(dismiss, { relatedTarget: page })
    fireEvent.click(dismiss)

    await waitFor(() => expect(document.activeElement?.id).toBe("page-control"))
  })

  it("focuses main after hiding a terminal hint with no restore row", async () => {
    const completed = batch({ status: "completed" })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling(completed.id) },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: `/api/imports/${completed.id}`, json: completed },
    ])

    renderWithQuery(
      createElement(
        "main",
        { tabIndex: -1 },
        createElement(
          ActiveImportProvider,
          null,
          createElement(Starter),
          createElement(ImportProgressPill)
        )
      )
    )

    fireEvent.click(screen.getByText("start"))
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Import-Hinweis ausblenden",
      })
    )

    await waitFor(() => expect(document.activeElement?.tagName).toBe("MAIN"))
  })

  it("focuses main after hiding an active pill outside the imports page", async () => {
    const active = batch()

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: `/api/imports/${active.id}`, json: active },
    ])

    renderWithQuery(
      createElement(
        "main",
        { tabIndex: -1 },
        createElement(
          ActiveImportProvider,
          null,
          createElement(ImportProgressPill)
        )
      )
    )

    fireEvent.click(
      await screen.findByRole("button", {
        name: /Import-Fortschritt ausblenden/,
      })
    )

    await waitFor(() => expect(document.activeElement?.tagName).toBe("MAIN"))
  })

  it("dismisses through the pill's actual close button and persists it", async () => {
    const active = batch()

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderProvider()

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("button", { name: /Import-Fortschritt ausblenden/ })
    )
    await waitFor(() =>
      expect(
        screen.queryByText("Kategorien werden ermittelt…")
      ).not.toBeInTheDocument()
    )
    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? "null"
      ) as {
        version: number
        entries: Array<{ id: string; completedAt: string | null }>
      }
      expect(store.entries.find((entry) => entry.id === active.id)).toEqual({
        id: active.id,
        completedAt: active.completedAt,
      })
    })
  })

  it("queues showBatch removal of a persisted dismissal until discovery resolves", async () => {
    const local = batch({ id: "local" })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: local.id, completedAt: null }],
      })
    )

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, showBatch } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling(local.id) },
          "start"
        ),
        createElement("button", { onClick: () => showBatch(local.id) }, "show")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery(), gate },
      { url: `/api/imports/${local.id}`, json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await screen.findByText("umsatz.csv")
    fireEvent.click(screen.getByText("show"))
    release()

    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? "null"
      ) as { entries: Array<{ id: string }> } | null
      expect(store?.entries.some((entry) => entry.id === local.id)).toBe(false)
    })
  })

  it("lets a dismissal win over a queued show before discovery", async () => {
    const local = batch({ id: "local" })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: local.id, completedAt: null }],
      })
    )

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, showBatch, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling(local.id) },
          "start"
        ),
        createElement("button", { onClick: () => showBatch(local.id) }, "show"),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery(), gate },
      { url: `/api/imports/${local.id}`, json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    await screen.findByText("umsatz.csv")
    fireEvent.click(screen.getByText("show"))
    fireEvent.click(screen.getByText("dismiss"))
    release()

    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? "null"
      ) as { entries: Array<{ id: string }> } | null
      // The last action was dismiss; discovery must not un-dismiss it.
      expect(store?.entries.some((entry) => entry.id === local.id)).toBe(true)
    })
  })

  it("re-shows a displaced discovered batch after its dismissal was cleared", async () => {
    const active = batch({ id: "batch-1", status: "labeling" })
    const second = batch({
      id: "batch-2",
      fileName: "second.csv",
      status: "labeling",
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )

    function Controls() {
      const { showBatch, startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => showBatch(active.id) },
          "show"
        ),
        createElement(
          "button",
          { onClick: () => startPolling(second.id) },
          "start-2"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: `/api/imports/${active.id}`, json: active },
      { url: `/api/imports/${second.id}`, json: second },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(queryClient.getQueryData(["import-current"])).toEqual(
        discovery({ active })
      )
    )
    expect(screen.queryByText("umsatz.csv")).not.toBeInTheDocument()

    fireEvent.click(screen.getByText("show"))
    expect(await screen.findByText("umsatz.csv")).toBeInTheDocument()

    fireEvent.click(screen.getByText("start-2"))
    expect(await screen.findByText("second.csv")).toBeInTheDocument()

    // Dismissing the displacing batch falls back to the re-shown discovered
    // batch; a stale persisted-dismissal memo must not hide it again.
    fireEvent.click(screen.getByText("dismiss"))
    expect(await screen.findByText("umsatz.csv")).toBeInTheDocument()
  })

  it("re-shows a batch even when its persisted dismissal cannot be removed", async () => {
    const active = batch()
    const local = readableButUnwritableStorage({
      [DISMISSED_KEY_1]: JSON.stringify({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      }),
    })
    vi.stubGlobal("localStorage", local.storage)
    vi.stubGlobal("sessionStorage", throwingStorage())

    function Show() {
      const { showBatch } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => showBatch(active.id) },
        "show"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Show),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "show" })).toBeInTheDocument()
    )
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByText("show"))
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    // The entry stayed behind because neither storage accepted the write;
    // the session-level show still wins.
    expect(local.map.has(DISMISSED_KEY_1)).toBe(true)
  })

  it("shows a dismissed batch again via showBatch", async () => {
    const active = batch()

    function Controls() {
      const { showBatch, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement("button", { onClick: clearActive }, "dismiss"),
        createElement("button", { onClick: () => showBatch("batch-1") }, "show")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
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

    fireEvent.click(screen.getByText("show"))
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? "null"
      ) as { entries: Array<{ id: string }> }
      expect(store.entries.some((entry) => entry.id === active.id)).toBe(false)
    })
  })

  it("replaces a stale terminal query when the history restores a live row", async () => {
    const terminal = batch({
      id: "batch-1",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    // The history row is newer than this stale per-batch cache (e.g. another
    // tab deleted a label and re-pointed the batch to labeling).
    const rePointed = batch({
      id: "batch-1",
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })

    function Controls() {
      const { clearActive, showBatch } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement("button", { onClick: clearActive }, "dismiss"),
        createElement(
          "button",
          { onClick: () => showBatch(rePointed.id, rePointed) },
          "show"
        )
      )
    }

    const { calls } = stubFetch([
      { url: "/api/imports/current", json: discovery({ active: terminal }) },
      { url: "/api/imports/batch-1", json: terminal },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    expect(await screen.findByText("Import abgeschlossen")).toBeInTheDocument()
    fireEvent.click(screen.getByText("dismiss"))
    await waitFor(() =>
      expect(screen.queryByText("Import abgeschlossen")).not.toBeInTheDocument()
    )

    fireEvent.click(screen.getByText("show"))
    // The restored row is active; a terminal cached query must not keep the
    // pill on the old summary and suppress the resumed 1 Hz poll.
    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
    const batchCalls = () =>
      calls.filter((call) => call.url.includes("/api/imports/batch-1")).length
    const beforePoll = batchCalls()
    await waitFor(() => expect(batchCalls()).toBeGreaterThan(beforePoll), {
      timeout: 2500,
    })
  })

  it("replaces an older live cache and persists the history row's epoch", async () => {
    const oldLive = batch({
      id: "batch-1",
      status: "labeling",
      updatedAt: "2026-01-01T11:00:00.000Z",
      completedAt: "2026-01-01T10:00:00.000Z",
    })
    const rePointed = batch({
      id: "batch-1",
      status: "labeling",
      updatedAt: "2026-01-01T12:00:00.000Z",
      completedAt: "2026-01-01T11:00:00.000Z",
    })

    function Controls() {
      const { clearActive, showBatch } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement("button", { onClick: clearActive }, "dismiss"),
        createElement(
          "button",
          { onClick: () => showBatch(rePointed.id, rePointed) },
          "show"
        )
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active: oldLive }) },
      { url: "/api/imports/batch-1", json: oldLive },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Kategorien werden erneut ermittelt…")
    ).toBeInTheDocument()
    // The history row is the newer re-point; the cached live snapshot still
    // carries the previous completion epoch.
    fireEvent.click(screen.getByText("show"))
    fireEvent.click(screen.getByText("dismiss"))

    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? '{"entries":[]}'
      ) as { entries: Array<{ id: string; completedAt: string | null }> }
      expect(store.entries.find((entry) => entry.id === rePointed.id)).toEqual({
        id: rePointed.id,
        completedAt: rePointed.completedAt,
      })
    })
  })

  it("re-shows the discovered import after dismissing a locally started batch", async () => {
    const active = batch({ id: "batch-1", status: "labeling" })
    const local = batch({ id: "batch-2", status: "failed", error: "boom" })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("batch-2") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active }),
      },
      { url: "/api/imports/batch-1", json: active },
      { url: "/api/imports/batch-2", json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()

    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("Import fehlgeschlagen")).toBeInTheDocument()

    // Dismissing the failed local batch must not hide the still-running
    // discovered batch.
    fireEvent.click(screen.getByText("dismiss"))
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()
  })

  it("announces a discovered batch completing while a local batch owns the pill", async () => {
    const success = vi.spyOn(toast, "success")
    const discovered = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "labeling",
    })
    const finished = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const local = batch({
      id: "local",
      fileName: "local.csv",
      status: "importing",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling("local") },
        "start"
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active: discovered }),
      },
      { url: "/api/imports/discovered", json: finished, gate },
      { url: "/api/imports/local", json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    expect(
      await screen.findByText("Transaktionen werden gespeichert…")
    ).toBeInTheDocument()

    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("discovered.csv")
    // The local batch still owns the pill.
    expect(
      screen.getByText("Transaktionen werden gespeichert…")
    ).toBeInTheDocument()
  })

  it("announces a dismissed local batch after a newer local batch replaces it", async () => {
    const success = vi.spyOn(toast, "success")
    const first = batch({
      id: "first",
      fileName: "first.csv",
      status: "completed",
    })
    const second = batch({
      id: "second",
      fileName: "second.csv",
      status: "importing",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling(first.id) },
          "start-1"
        ),
        createElement(
          "button",
          { onClick: () => startPolling(second.id) },
          "start-2"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: `/api/imports/${first.id}`, json: first, gate },
      { url: `/api/imports/${second.id}`, json: second },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start-1"))
    fireEvent.click(screen.getByText("dismiss"))

    fireEvent.click(screen.getByText("start-2"))
    expect(
      await screen.findByText("Transaktionen werden gespeichert…")
    ).toBeInTheDocument()

    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("first.csv")
  })

  it("keeps the discovered terminal card when it finishes after the local pill is dismissed", async () => {
    const success = vi.spyOn(toast, "success")
    const discovered = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "labeling",
    })
    const finished = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const local = batch({
      id: "local",
      fileName: "local.csv",
      status: "failed",
      error: "local failure",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("local") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active: discovered }),
      },
      { url: "/api/imports/discovered", json: finished, gate },
      { url: "/api/imports/local", json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("Import fehlgeschlagen")).toBeInTheDocument()
    // The local batch is dismissed, so the discovered batch owns the pill.
    fireEvent.click(screen.getByText("dismiss"))
    expect(
      await screen.findByText("Kategorien werden ermittelt…")
    ).toBeInTheDocument()

    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(success.mock.calls[0]?.[1]?.description).toContain("discovered.csv")
    // It was the visible pill when it finished: keep the summary until the
    // user dismisses it, instead of vanishing behind a stale local id.
    expect(await screen.findByText("Import abgeschlossen")).toBeInTheDocument()
    expect(screen.getByText("discovered.csv")).toBeInTheDocument()
  })

  it("does not resurrect a discovered batch that finished behind a local one", async () => {
    const success = vi.spyOn(toast, "success")
    const discovered = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "labeling",
    })
    const finished = batch({
      id: "discovered",
      fileName: "discovered.csv",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const local = batch({
      id: "local",
      fileName: "local.csv",
      status: "failed",
      error: "local failure",
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("local") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ active: discovered }),
      },
      { url: "/api/imports/discovered", json: finished, gate },
      { url: "/api/imports/local", json: local },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start"))
    expect(await screen.findByText("Import fehlgeschlagen")).toBeInTheDocument()
    // Now the local batch owns the pill; the discovered batch finishes behind
    // it and must not resurface after the local pill is dismissed.
    release()
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText("dismiss"))

    await waitFor(() =>
      expect(screen.queryByText("local.csv")).not.toBeInTheDocument()
    )
    expect(screen.queryByText("discovered.csv")).not.toBeInTheDocument()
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
    const descriptions = failure.mock.calls.map(
      ([, options]) => options?.description
    )
    expect(descriptions[0]).toContain("Der Import ist fehlgeschlagen")
    expect(descriptions[1]).toContain("Der Import ist fehlgeschlagen")
    expect(descriptions[1]).toContain("second.csv")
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
        json: discovery({ recentOutcomes: [newer] }),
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
        json: discovery({ recentOutcomes: [newer] }),
      },
    ])
    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[newer.id]).toBe(marker(newer))
    )
    expect(success).toHaveBeenCalledTimes(2)
  })

  it("scopes acknowledgments per user", async () => {
    const failure = vi.spyOn(toast, "error")
    // User 1 already has a store in this browser.
    seedAcks(ACK_KEY_1)
    const failed = batch({
      id: "user-2-batch",
      status: "failed",
      error: "user 2 failure",
    })

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ storageId: STORAGE_ID_2, recentOutcomes: [failed] }),
      },
    ])

    renderProvider()

    // User 2 has no acks: the newest failure is announced and stored under
    // user 2's key, never the shared one.
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    expect(storedAcks(ACK_KEY_2)?.batches[failed.id]).toBe(marker(failed))
    // User 1's store is untouched.
    expect(storedAcks(ACK_KEY_1)).toMatchObject({ version: 1, batches: {} })
  })

  it("keeps an earlier active dismissal when a later batch is dismissed", async () => {
    const first = batch({
      id: "batch-1",
      fileName: "first.csv",
      status: "labeling",
      completedAt: "2026-01-01T10:00:00.000Z",
    })
    const second = batch({
      id: "batch-2",
      fileName: "second.csv",
      status: "labeling",
      completedAt: "2026-01-01T11:00:00.000Z",
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling(first.id) },
          "start-1"
        ),
        createElement(
          "button",
          { onClick: () => startPolling(second.id) },
          "start-2"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: `/api/imports/${first.id}`, json: first },
      { url: `/api/imports/${second.id}`, json: second },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    const readEntries = () =>
      (
        JSON.parse(
          localStorage.getItem(DISMISSED_KEY_1) ?? '{"entries":[]}'
        ) as {
          entries: Array<{ id: string; completedAt: string | null }>
        }
      ).entries

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start-1"))
    await screen.findByText("first.csv")
    fireEvent.click(screen.getByText("dismiss"))
    await waitFor(() =>
      expect(readEntries().find((entry) => entry.id === first.id)).toEqual({
        id: first.id,
        completedAt: first.completedAt,
      })
    )

    fireEvent.click(screen.getByText("start-2"))
    await screen.findByText("second.csv")
    fireEvent.click(screen.getByText("dismiss"))
    await waitFor(() =>
      expect(readEntries().find((entry) => entry.id === second.id)).toEqual({
        id: second.id,
        completedAt: second.completedAt,
      })
    )
    // Dismissing another batch must not rewrite the first entry's epoch.
    expect(readEntries().find((entry) => entry.id === first.id)).toEqual({
      id: first.id,
      completedAt: first.completedAt,
    })
  })

  it("persists a dismissal recorded before discovery resolves", async () => {
    const active = batch({ id: "local", fileName: "local.csv" })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    function Controls() {
      const { startPolling, clearActive } = useActiveImport()
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { onClick: () => startPolling("local") },
          "start"
        ),
        createElement("button", { onClick: clearActive }, "dismiss")
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }), gate },
      { url: "/api/imports/local", json: active },
    ])

    const first = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Controls),
        createElement(ImportProgressPill)
      )
    )

    fireEvent.click(screen.getByText("start"))
    fireEvent.click(screen.getByText("dismiss"))
    release()

    await waitFor(() => {
      const store = JSON.parse(
        localStorage.getItem(DISMISSED_KEY_1) ?? '{"version":1,"entries":[]}'
      ) as {
        version: number
        entries: Array<{ id: string; completedAt: string | null }>
      }
      expect(store.version).toBe(1)
      expect(store.entries.find((entry) => entry.id === active.id)).toEqual({
        id: active.id,
        completedAt: active.completedAt,
      })
    })

    first.unmount()
    localStorage.removeItem(ACK_KEY_1)
    sessionStorage.removeItem(ACK_KEY_1)
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/local", json: active },
    ])
    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    expect(screen.queryByText("local.csv")).not.toBeInTheDocument()
  })

  it("persists an ack recorded before discovery resolves", async () => {
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ status: "failed", error: "boom" })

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

    // The ack was recorded while discovery was still pending (storageId
    // unknown).
    release()
    await waitFor(() =>
      expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))
    )

    // A reload finds the persistent marker and does not replay the toast.
    first.unmount()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
      },
    ])
    renderProvider()

    await waitFor(() =>
      expect(storedAcks()?.batches[failed.id]).toBe(marker(failed))
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("falls back to sessionStorage when localStorage is unavailable", async () => {
    const failure = vi.spyOn(toast, "error")
    const session = memoryStorage()
    vi.stubGlobal("localStorage", throwingStorage())
    vi.stubGlobal("sessionStorage", session.storage)

    const failed = batch({ status: "failed", error: "blocked storage" })
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
      },
    ])

    const first = renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    const stored = JSON.parse(
      session.map.get(ACK_KEY_1) ?? "null"
    ) as StoredAcks | null
    expect(stored?.batches[failed.id]).toBe(marker(failed))

    first.unmount()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
      },
    ])
    renderProvider()

    await waitFor(() =>
      expect(JSON.parse(session.map.get(ACK_KEY_1) ?? "null")).toMatchObject({
        batches: { [failed.id]: marker(failed) },
      })
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("prefers the newer sessionStorage copy when localStorage is quota-blocked", async () => {
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ status: "failed", error: "quota blocked" })
    const local = readableButUnwritableStorage({
      [ACK_KEY_1]: JSON.stringify({ version: 1, savedAt: 1, batches: {} }),
    })
    const session = memoryStorage()
    vi.stubGlobal("localStorage", local.storage)
    vi.stubGlobal("sessionStorage", session.storage)

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
      },
    ])

    const first = renderProvider()

    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    // The new marker could only be written to sessionStorage.
    await waitFor(() =>
      expect(JSON.parse(session.map.get(ACK_KEY_1) ?? "null")).toMatchObject({
        batches: { [failed.id]: marker(failed) },
      })
    )

    first.unmount()
    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [failed] }),
      },
    ])
    renderProvider()

    // The readable-but-stale localStorage copy must not shadow the newer
    // session copy and replay the toast.
    await waitFor(() =>
      expect(JSON.parse(session.map.get(ACK_KEY_1) ?? "null")).toMatchObject({
        version: 1,
      })
    )
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("falls back to sessionStorage for dismissals too", async () => {
    const session = memoryStorage()
    vi.stubGlobal("localStorage", throwingStorage())
    vi.stubGlobal("sessionStorage", session.storage)

    const active = batch()

    function Dismiss() {
      const { clearActive } = useActiveImport()
      return createElement("button", { onClick: clearActive }, "dismiss")
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])

    const first = renderWithQuery(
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
        JSON.parse(session.map.get(DISMISSED_KEY_1) ?? "null")
      ).toMatchObject({
        version: 1,
        entries: [{ id: active.id, completedAt: null }],
      })
    )

    first.unmount()
    stubFetch([
      { url: "/api/imports/current", json: discovery({ active }) },
      { url: "/api/imports/batch-1", json: active },
    ])
    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(JSON.parse(session.map.get(ACK_KEY_1) ?? "null")).toMatchObject({
        version: 1,
      })
    )
    // The dismissal itself (not just the ack store) survived the remount in
    // the per-tab fallback.
    expect(
      JSON.parse(session.map.get(DISMISSED_KEY_1) ?? "null")
    ).toMatchObject({
      version: 1,
      entries: [{ id: active.id, completedAt: null }],
    })
    expect(
      screen.queryByText("Kategorien werden ermittelt…")
    ).not.toBeInTheDocument()
  })

  it("merges an ack written by another tab when persisting", async () => {
    const failure = vi.spyOn(toast, "error")
    const failed = batch({ id: "batch-1", status: "failed", error: "boom" })

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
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

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    // Discovery has settled and written its (empty) store.
    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )

    // Another tab acknowledges a different batch after this tab discovered.
    const otherMarker = "completed:2026-01-01T09:00:00.000Z"
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        batches: { "other-batch": otherMarker },
        savedAt: Date.now() + 1000,
      })
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))

    const stored = storedAcks()
    expect(stored?.batches["other-batch"]).toBe(otherMarker)
    expect(stored?.batches[failed.id]).toBe(marker(failed))
  })

  it("does not announce a completion another tab already acknowledged", async () => {
    const success = vi.spyOn(toast, "success")
    const completed = batch({ status: "completed" })

    function Starter() {
      const { startPolling } = useActiveImport()
      return createElement(
        "button",
        { onClick: () => startPolling(completed.id) },
        "start"
      )
    }

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: `/api/imports/${completed.id}`, json: completed },
    ])

    const { queryClient } = renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )

    // Another tab has already seen and announced this completion.
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        batches: { [completed.id]: marker(completed) },
        savedAt: Date.now() + 1000,
      })
    )

    fireEvent.click(screen.getByText("start"))
    await waitFor(() =>
      expect(queryClient.getQueryData(["import", completed.id])).toEqual(
        completed
      )
    )

    expect(success).not.toHaveBeenCalled()
    // The duplicate toast is suppressed, but this tab still invalidates its
    // own caches after observing the terminal transition.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["analytics"] })
    expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))
  })

  it("does not let an older same-batch marker overwrite another tab's newer one", async () => {
    const success = vi.spyOn(toast, "success")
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

    const completed = batch({
      id: "batch-1",
      status: "completed",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })
    const failed = batch({
      id: "batch-2",
      status: "failed",
      error: "second failed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })

    stubFetch([
      { url: "/api/imports/current", json: discovery() },
      { url: "/api/imports/batch-1", json: completed },
      { url: "/api/imports/batch-2", json: failed },
    ])

    renderWithQuery(
      createElement(
        ActiveImportProvider,
        null,
        createElement(Starter),
        createElement(ImportProgressPill)
      )
    )

    await waitFor(() =>
      expect(storedAcks()).toMatchObject({ version: 1, batches: {} })
    )
    fireEvent.click(screen.getByText("start-1"))
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    expect(storedAcks()?.batches[completed.id]).toBe(marker(completed))

    // Another tab saw the same batch complete again after a label reset.
    const newerMarker = "completed:2026-01-01T11:00:00.000Z"
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        batches: { [completed.id]: newerMarker },
        savedAt: Date.now() + 1000,
      })
    )

    fireEvent.click(screen.getByText("start-2"))
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))

    const stored = storedAcks()
    expect(stored?.batches[completed.id]).toBe(newerMarker)
    expect(stored?.batches[failed.id]).toBe(marker(failed))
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
        json: discovery({ recentOutcomes: [prior] }),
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
    expect(failure.mock.calls[0]?.[1]?.description).toContain(
      "Der Import ist fehlgeschlagen"
    )
    expect(failure.mock.calls[0]?.[1]?.description).toContain("prior.csv")
  })
})

describe("import browser store", () => {
  it("keeps the newer marker across tabs without dropping other batches", () => {
    const older = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T10:00:00.000Z",
    })
    const newer = batch({
      id: "batch-a",
      status: "failed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const other = batch({ id: "batch-b", status: "completed" })

    const base = withAcknowledged(
      withAcknowledged(emptyAckStore(), older),
      other
    )
    const merged = mergeAckStores(
      base,
      withAcknowledged(emptyAckStore(), newer)
    )

    expect(merged.batches[newer.id]).toBe(marker(newer))
    expect(merged.batches[other.id]).toBe(marker(other))
  })

  it("evicts the oldest acknowledgments beyond the bounded capacity", () => {
    let store = emptyAckStore()
    for (let i = 0; i < 30; i++) {
      store = withAcknowledged(
        store,
        batch({ id: `batch-${i}`, status: "completed" })
      )
    }

    expect(Object.keys(store.batches)).toHaveLength(25)
    expect(store.batches["batch-0"]).toBeUndefined()
    expect(store.batches["batch-29"]).toBe(
      marker(batch({ id: "batch-29", status: "completed" }))
    )
  })

  it("keeps a just-acknowledged older outcome even when 25 newer markers exist", () => {
    let store = emptyAckStore()
    for (let i = 0; i < 25; i++) {
      const newer = batch({
        id: `newer-${i}`,
        status: "completed",
        updatedAt: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(),
      })
      // All acknowledged before the older outcome below.
      store = withAcknowledged(store, newer, 1_000 + i)
    }
    const older = batch({
      id: "older",
      status: "failed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    store = withAcknowledged(store, older, 5_000)

    expect(store.batches[older.id]).toBe(marker(older))
    expect(Object.keys(store.batches)).toHaveLength(25)
    // The oldest *acknowledgment* loses, not the oldest outcome.
    expect(store.batches["newer-0"]).toBeUndefined()
  })

  it("ranks legacy markers below a fresh acknowledgment even if their times are ahead", () => {
    // A legacy copy has no action time. Using its server marker time as action
    // recency would let a server clock ahead of this client evict a fresh
    // acknowledgment on every write/read.
    const legacy: Record<string, string> = {}
    const ahead = new Date(Date.now() + 5 * 60_000).toISOString()
    for (let i = 0; i < 25; i++) {
      legacy[`legacy-${i}`] = `completed:${ahead}`
    }
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, savedAt: 1, batches: legacy })
    )
    const fresh = batch({
      id: "fresh",
      status: "failed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })

    writeAckStore(
      STORAGE_ID_1,
      withAcknowledged(readAckStore(STORAGE_ID_1)!, fresh)
    )

    const stored = readAckStore(STORAGE_ID_1)
    expect(stored?.batches[fresh.id]).toBe(marker(fresh))
    expect(Object.keys(stored?.batches ?? {})).toHaveLength(25)
    // The fresh acknowledgment displaces one legacy marker, not itself.
    expect(
      Object.keys(stored?.batches ?? {}).filter((id) =>
        id.startsWith("legacy-")
      )
    ).toHaveLength(24)
  })

  it("does not replay a just-acknowledged older outcome on the next load", async () => {
    const failure = vi.spyOn(toast, "error")
    const older = batch({
      id: "older",
      status: "failed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    const batches: Record<string, string> = {}
    const ackedAt: Record<string, number> = {}
    for (let i = 0; i < 25; i++) {
      const newer = batch({
        id: `newer-${i}`,
        status: "completed",
        updatedAt: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(),
      })
      batches[newer.id] = marker(newer)
      ackedAt[newer.id] = 1_000 + i
    }
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, savedAt: 1, batches, ackedAt })
    )

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [older] }),
      },
    ])
    const first = renderProvider()
    await waitFor(() => expect(failure).toHaveBeenCalledTimes(1))
    await waitFor(() => {
      expect(storedAcks()?.batches[older.id]).toBe(marker(older))
      // The just-acknowledged older outcome is the newest action, so it
      // survives the 25 newer markers on disk.
      expect(storedAcks()?.ackedAt?.[older.id]).toBeGreaterThan(1_024)
    })
    first.unmount()

    const secondStub = stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [older] }),
      },
    ])
    renderProvider()
    await waitFor(() =>
      expect(
        secondStub.calls.filter((call) =>
          call.url.includes("/api/imports/current")
        )
      ).toHaveLength(1)
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(failure).toHaveBeenCalledTimes(1)
  })

  it("re-touches a returned acknowledged outcome before a new acknowledgment trims the store", async () => {
    const success = vi.spyOn(toast, "success")
    const oldAcked = batch({
      id: "old-acked",
      status: "completed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    const fresh = batch({
      id: "fresh",
      status: "completed",
      updatedAt: "2026-01-03T00:00:00.000Z",
    })
    const batches: Record<string, string> = {
      [oldAcked.id]: marker(oldAcked),
    }
    const ackedAt: Record<string, number> = { [oldAcked.id]: 1 }
    for (let i = 0; i < 24; i++) {
      const other = batch({
        id: `other-${i}`,
        status: "completed",
        updatedAt: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(),
      })
      batches[other.id] = marker(other)
      ackedAt[other.id] = 2 + i
    }
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, savedAt: 1, batches, ackedAt })
    )

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [fresh, oldAcked] }),
      },
    ])
    const first = renderProvider()
    // Only the genuinely new outcome is news; the old one was acknowledged.
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(storedAcks()?.batches[oldAcked.id]).toBe(marker(oldAcked))
    )
    first.unmount()

    stubFetch([
      {
        url: "/api/imports/current",
        json: discovery({ recentOutcomes: [fresh, oldAcked] }),
      },
    ])
    renderProvider()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Without the touch, the fresh acknowledgment would evict the old marker
    // and replay it here.
    expect(success).toHaveBeenCalledTimes(1)
  })

  it("keeps the newest markers when two full copies are unioned", () => {
    const local: Record<string, string> = {}
    const session: Record<string, string> = {}
    for (let i = 0; i < 25; i++) {
      local[`local-${i}`] = marker(
        batch({
          id: `local-${i}`,
          status: "completed",
          updatedAt: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
        })
      )
      session[`session-${i}`] = marker(
        batch({
          id: `session-${i}`,
          status: "completed",
          updatedAt: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
        })
      )
    }
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, savedAt: 1, batches: local })
    )
    sessionStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, savedAt: 2, batches: session })
    )

    const store = readAckStore(STORAGE_ID_1)
    expect(Object.keys(store!.batches)).toHaveLength(25)
    expect(store!.batches["local-0"]).toBe(local["local-0"])
    expect(store!.batches["session-0"]).toBeUndefined()
  })

  it("treats a newer marker as acknowledging an older snapshot", () => {
    const older = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    const newer = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const store = withAcknowledged(emptyAckStore(), newer)

    expect(isAcknowledged(store, older)).toBe(true)
    expect(isAcknowledged(emptyAckStore(), newer)).toBe(false)
  })

  it("does not treat a same-millisecond status change as already acknowledged", () => {
    const completed = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const failed = batch({
      id: "batch-a",
      status: "failed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const store = withAcknowledged(emptyAckStore(), completed)

    // The post-completion prune can fail in the same millisecond; the
    // failure is a distinct transition and must still be announced.
    expect(isAcknowledged(store, failed)).toBe(false)
    expect(isAcknowledged(store, completed)).toBe(true)
  })

  it("parses acknowledgment markers whose raw status contains a colon", () => {
    const raw = batch({
      id: "batch-a",
      status: "legacy:status",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const completed = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const store = withAcknowledged(emptyAckStore(), raw)

    expect(isAcknowledged(store, raw)).toBe(true)
    // Without suffix parsing, the colon inside the raw status would be read as
    // the separator and make the unknown marker look newer than this one.
    expect(isAcknowledged(store, completed)).toBe(false)
    expect(markerStatus(`legacy:status:${raw.updatedAt}`)).toBe("legacy:status")
  })

  it("merges same-millisecond markers deterministically in favor of failure", () => {
    const completed = batch({
      id: "batch-a",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    const failed = batch({
      id: "batch-a",
      status: "failed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })

    expect(
      mergeAckStores(
        withAcknowledged(emptyAckStore(), completed),
        withAcknowledged(emptyAckStore(), failed)
      ).batches["batch-a"]
    ).toBe(marker(failed))
    // The reverse overlay must not hide the failure behind the completion.
    expect(
      mergeAckStores(
        withAcknowledged(emptyAckStore(), failed),
        withAcknowledged(emptyAckStore(), completed)
      ).batches["batch-a"]
    ).toBe(marker(failed))
  })

  it("lets a persisted epoch dismiss the same or an older snapshot only", () => {
    const older = batch({
      id: "batch-a",
      completedAt: "2026-01-01T10:00:00.000Z",
    })
    const newer = batch({
      id: "batch-a",
      completedAt: "2026-01-01T11:00:00.000Z",
    })
    const entries = [{ id: "batch-a", completedAt: newer.completedAt }]

    expect(isDismissedByEntry(entries, newer)).toBe(true)
    expect(isDismissedByEntry(entries, older)).toBe(true)
    expect(
      isDismissedByEntry(
        [{ id: "batch-a", completedAt: older.completedAt }],
        newer
      )
    ).toBe(false)
    expect(isDismissedByEntry(entries, batch({ id: "other" }))).toBe(false)
  })

  it("dedupes a hand-edited dismissal store keeping the highest epoch", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        entries: [
          { id: "batch-a", completedAt: "2026-01-01T10:00:00.000Z" },
          { id: "batch-a", completedAt: "2026-01-01T12:00:00.000Z" },
          { id: "batch-b", completedAt: null },
        ],
      })
    )

    expect(readDismissed(STORAGE_ID_1)).toEqual([
      { id: "batch-a", completedAt: "2026-01-01T12:00:00.000Z" },
      { id: "batch-b", completedAt: null },
    ])
  })

  it("keeps an older valid dismissal when the newer copy is corrupt", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-a", completedAt: null }],
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({ version: 999, savedAt: 2, entries: "nope" })
    )

    expect(readDismissed(STORAGE_ID_1)).toEqual([
      { id: "batch-a", completedAt: null },
    ])
  })

  it("lets a removal tombstone win over a stale older dismissal", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-a", completedAt: null }],
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 2, entries: [] })
    )
    sessionStorage.setItem(
      REMOVED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 2, ids: { "batch-a": 2 } })
    )

    expect(readDismissed(STORAGE_ID_1)).toEqual([])
  })

  it("merges dismissals from both storage copies instead of dropping one", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [
          { id: "local-only", completedAt: null },
          { id: "shared", completedAt: "2026-01-01T10:00:00.000Z" },
        ],
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 2,
        entries: [
          { id: "session-only", completedAt: null },
          { id: "shared", completedAt: "2026-01-01T11:00:00.000Z" },
        ],
      })
    )

    const entries = readDismissed(STORAGE_ID_1)
    expect(entries).toEqual(
      expect.arrayContaining([
        { id: "local-only", completedAt: null },
        { id: "session-only", completedAt: null },
        { id: "shared", completedAt: "2026-01-01T11:00:00.000Z" },
      ])
    )
    // The same id keeps the higher completion epoch, not whichever copy wins.
    expect(entries?.filter((entry) => entry.id === "shared")).toHaveLength(1)
  })

  it("bounds a read union of two full divergent copies", () => {
    const entry = (id: string, minute: number) => ({
      id,
      completedAt: new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString(),
    })
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: Array.from({ length: 50 }, (_, i) => entry(`local-${i}`, i)),
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 2,
        entries: Array.from({ length: 50 }, (_, i) =>
          entry(`session-${i}`, 50 + i)
        ),
      })
    )

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    // The session copy holds the 50 newest epochs, so the older local set is
    // trimmed away instead of doubling the read result.
    expect(entries.map((entry) => entry.id)).toContain("session-49")
    expect(entries.map((entry) => entry.id)).not.toContain("local-0")
  })

  it("preserves a tombstone another tab writes during a dismissal write", () => {
    const base = localStorage
    const concurrent = JSON.stringify({
      version: 1,
      savedAt: 1,
      ids: { "other-id": 5 },
    })
    let removedReads = 0
    const storage: Storage = {
      get length() {
        return base.length
      },
      clear: () => base.clear(),
      key: (index: number) => base.key(index),
      removeItem: (key: string) => base.removeItem(key),
      setItem: (key: string, value: string) => base.setItem(key, value),
      getItem: (key: string) => {
        if (key !== REMOVED_KEY_1) return base.getItem(key)
        removedReads++
        // The snapshot (and the copy read used for filtering) sees no
        // tombstone; by the final write another tab has added one for an
        // unrelated id.
        if (removedReads <= 2) return null
        // Model the other tab's actual write, not just a read: the guarded
        // dismissal write may not touch this store at all.
        base.setItem(REMOVED_KEY_1, concurrent)
        return concurrent
      },
    }
    vi.stubGlobal("localStorage", storage)

    writeDismissed(STORAGE_ID_1, [{ id: "batch-a", completedAt: null }])

    const stored = JSON.parse(
      (base.getItem(REMOVED_KEY_1) as string) ?? "{}"
    ) as { ids?: Record<string, number> }
    expect(stored.ids).toMatchObject({ "other-id": 5 })
    expect(stored.ids).not.toHaveProperty("batch-a")
  })

  it("does not resurrect a tombstone another tab clears during a dismissal write", () => {
    const base = localStorage
    base.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-x", completedAt: null }],
        entryAt: { "batch-x": 1 },
      })
    )
    base.setItem(
      REMOVED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 10, ids: { "batch-x": 10 } })
    )
    const storage: Storage = {
      get length() {
        return base.length
      },
      clear: () => base.clear(),
      key: (index: number) => base.key(index),
      removeItem: (key: string) => base.removeItem(key),
      getItem: (key: string) => base.getItem(key),
      setItem: (key: string, value: string) => {
        base.setItem(key, value)
        // A concurrent "Fortschritt anzeigen" for batch-x lands after this
        // write's initial snapshot but before its tombstone write: it removes
        // the entry and clears the tombstone in both copies.
        if (key === DISMISSED_KEY_1) {
          base.removeItem(REMOVED_KEY_1)
          sessionStorage.removeItem(REMOVED_KEY_1)
        }
      },
    }
    vi.stubGlobal("localStorage", storage)

    writeDismissed(STORAGE_ID_1, [{ id: "batch-y", completedAt: null }])

    const stored = JSON.parse(
      (base.getItem(REMOVED_KEY_1) as string) ?? "{}"
    ) as { ids?: Record<string, number> }
    // The stale snapshot must not put batch-x's cleared tombstone back (that
    // would re-hide the entry a frozen copy still carries).
    expect(stored.ids).not.toHaveProperty("batch-x")
    expect(stored.ids).not.toHaveProperty("batch-y")
  })

  it("preserves a dismissal another tab writes during a dismissal write", () => {
    const base = localStorage
    const concurrent = JSON.stringify({
      version: 1,
      savedAt: 1,
      entries: [{ id: "other-id", completedAt: "2026-01-01T12:00:00.000Z" }],
    })
    let dismissedReads = 0
    const storage: Storage = {
      get length() {
        return base.length
      },
      clear: () => base.clear(),
      key: (index: number) => base.key(index),
      removeItem: (key: string) => base.removeItem(key),
      setItem: (key: string, value: string) => base.setItem(key, value),
      getItem: (key: string) => {
        if (key !== DISMISSED_KEY_1) return base.getItem(key)
        dismissedReads++
        // The initial snapshot is empty; by the final write another tab has
        // added an entry for an unrelated id.
        return dismissedReads === 2 ? concurrent : base.getItem(key)
      },
    }
    vi.stubGlobal("localStorage", storage)

    writeDismissed(STORAGE_ID_1, [{ id: "batch-a", completedAt: null }])

    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).toContain("batch-a")
    expect(ids).toContain("other-id")
  })

  it("preserves an acknowledgment another tab writes during a removal", () => {
    const base = localStorage
    const target = batch({ id: "target", status: "completed" })
    const concurrent = batch({
      id: "concurrent",
      status: "completed",
      updatedAt: "2026-01-01T12:00:00.000Z",
    })
    base.setItem(
      ACK_KEY_1,
      JSON.stringify({ version: 1, batches: { [target.id]: marker(target) } })
    )
    let ackReads = 0
    const storage: Storage = {
      get length() {
        return base.length
      },
      clear: () => base.clear(),
      key: (index: number) => base.key(index),
      removeItem: (key: string) => base.removeItem(key),
      setItem: (key: string, value: string) => base.setItem(key, value),
      getItem: (key: string) => {
        if (key !== ACK_KEY_1) return base.getItem(key)
        ackReads++
        if (ackReads === 1) return base.getItem(key)
        if (ackReads === 2) {
          return JSON.stringify({
            version: 1,
            batches: {
              [target.id]: marker(target),
              [concurrent.id]: marker(concurrent),
            },
          })
        }
        return base.getItem(key)
      },
    }
    vi.stubGlobal("localStorage", storage)

    const result = removeAcknowledged(STORAGE_ID_1, target.id, target.updatedAt)

    expect(result?.batches).not.toHaveProperty(target.id)
    expect(result?.batches[concurrent.id]).toBe(marker(concurrent))
    expect(readAckStore(STORAGE_ID_1)?.batches).toEqual({
      [concurrent.id]: marker(concurrent),
    })
  })

  it("merges markers from both storage copies instead of dropping one", () => {
    const fromLocal = batch({ id: "local-only", status: "completed" })
    const fromSession = batch({
      id: "session-only",
      status: "failed",
      updatedAt: "2026-01-01T11:00:00.000Z",
    })
    localStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        batches: { [fromLocal.id]: marker(fromLocal) },
      })
    )
    sessionStorage.setItem(
      ACK_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 2,
        batches: { [fromSession.id]: marker(fromSession) },
      })
    )

    expect(readAckStore(STORAGE_ID_1)?.batches).toEqual({
      [fromLocal.id]: marker(fromLocal),
      [fromSession.id]: marker(fromSession),
    })

    const third = batch({ id: "new", status: "completed" })
    writeAckStore(STORAGE_ID_1, withAcknowledged(emptyAckStore(), third))
    for (const area of [localStorage, sessionStorage]) {
      expect(
        JSON.parse(area.getItem(ACK_KEY_1) as string).batches
      ).toMatchObject({
        [fromLocal.id]: marker(fromLocal),
        [fromSession.id]: marker(fromSession),
        [third.id]: marker(third),
      })
    }
  })

  it("removes a dismissal from an older copy the newer copy never had", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [
          { id: "batch-a", completedAt: null },
          { id: "batch-c", completedAt: null },
        ],
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 2,
        entries: [
          { id: "batch-a", completedAt: null },
          { id: "batch-b", completedAt: null },
        ],
      })
    )

    removeDismissed(STORAGE_ID_1, "batch-a")

    // The newer (session) copy never had batch-c; the older local copy did.
    // Unioning first preserves it while removing batch-a from both copies.
    for (const area of [localStorage, sessionStorage]) {
      const entries = (
        JSON.parse(area.getItem(DISMISSED_KEY_1) as string) as {
          entries: Array<{ id: string }>
        }
      ).entries.map((entry) => entry.id)
      expect(entries).not.toContain("batch-a")
      expect(entries).toEqual(expect.arrayContaining(["batch-b", "batch-c"]))
    }
  })

  it("keeps a higher epoch that exists only in the other dismissal copy", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-a", completedAt: "2026-01-01T10:00:00.000Z" }],
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 2,
        entries: [{ id: "batch-a", completedAt: "2026-01-01T11:00:00.000Z" }],
      })
    )

    writeDismissed(STORAGE_ID_1, [{ id: "batch-b", completedAt: null }])

    for (const area of [localStorage, sessionStorage]) {
      const entries = (
        JSON.parse(area.getItem(DISMISSED_KEY_1) as string) as {
          entries: Array<{ id: string; completedAt: string | null }>
        }
      ).entries
      expect(entries.find((entry) => entry.id === "batch-a")).toEqual({
        id: "batch-a",
        completedAt: "2026-01-01T11:00:00.000Z",
      })
      expect(entries.map((entry) => entry.id)).toContain("batch-b")
    }
  })

  it("trims a two-copy dismissal union by completion epoch", () => {
    const local = Array.from({ length: 25 }, (_, i) => ({
      id: `local-${i}`,
      completedAt: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
    }))
    const session = Array.from({ length: 25 }, (_, i) => ({
      id: `session-${i}`,
      completedAt: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
    }))
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 1, entries: local })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 2, entries: session })
    )

    writeDismissed(STORAGE_ID_1, [
      { id: "new", completedAt: "2026-01-01T13:00:00.000Z" },
    ])

    for (const area of [localStorage, sessionStorage]) {
      const entries = (
        JSON.parse(area.getItem(DISMISSED_KEY_1) as string) as {
          entries: Array<{ id: string }>
        }
      ).entries
      expect(entries).toHaveLength(50)
      expect(entries.map((entry) => entry.id)).toContain("local-0")
      expect(entries.map((entry) => entry.id)).not.toContain("session-0")
      expect(entries.map((entry) => entry.id)).toContain("new")
    }

    removeDismissed(STORAGE_ID_1, "not-present")
    for (const area of [localStorage, sessionStorage]) {
      const entries = (
        JSON.parse(area.getItem(DISMISSED_KEY_1) as string) as {
          entries: unknown[]
        }
      ).entries
      expect(entries).toHaveLength(50)
    }
  })

  it("keeps a just-dismissed first run even at capacity", () => {
    for (let i = 0; i < 50; i++) {
      writeDismissed(STORAGE_ID_1, [
        {
          id: `batch-${i}`,
          completedAt: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
        },
      ])
    }
    writeDismissed(STORAGE_ID_1, [{ id: "first-run", completedAt: null }])
    writeDismissed(STORAGE_ID_1, [
      { id: "later", completedAt: "2026-01-02T10:00:00.000Z" },
    ])

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    expect(entries.map((entry) => entry.id)).toContain("first-run")
    expect(entries.map((entry) => entry.id)).toContain("later")
  })

  it("does not resurrect a removed dismissal from a frozen copy on later writes", () => {
    const stale = JSON.stringify({
      version: 1,
      savedAt: 1,
      entries: [{ id: "batch-a", completedAt: null }],
    })
    localStorage.setItem(DISMISSED_KEY_1, stale)
    vi.stubGlobal(
      "sessionStorage",
      readableButUnwritableStorage({ [DISMISSED_KEY_1]: stale }).storage
    )

    removeDismissed(STORAGE_ID_1, "batch-a")
    writeDismissed(STORAGE_ID_1, [{ id: "batch-b", completedAt: null }])

    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).not.toContain("batch-a")
    expect(ids).toContain("batch-b")
  })

  it("lets a later re-dismissal win over a frozen tombstone", () => {
    vi.stubGlobal(
      "sessionStorage",
      readableButUnwritableStorage({
        [DISMISSED_KEY_1]: JSON.stringify({
          version: 1,
          savedAt: 1,
          entries: [{ id: "batch-a", completedAt: null }],
        }),
        [`geldlage.import.dismissed-removed.${STORAGE_ID_1}`]: JSON.stringify({
          version: 1,
          savedAt: 10,
          ids: { "batch-a": 10 },
        }),
      }).storage
    )

    writeDismissed(STORAGE_ID_1, [{ id: "batch-a", completedAt: null }])

    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).toContain("batch-a")
  })

  it("lets a later cross-tab dismissal win over an older tombstone", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 20,
        entries: [{ id: "batch-a", completedAt: null }],
        entryAt: { "batch-a": 20 },
      })
    )
    sessionStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({ version: 1, savedAt: 10, entries: [] })
    )
    sessionStorage.setItem(
      `geldlage.import.dismissed-removed.${STORAGE_ID_1}`,
      JSON.stringify({ version: 1, savedAt: 10, ids: { "batch-a": 10 } })
    )

    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).toContain("batch-a")
  })

  it("keeps a frozen-copy tombstone when a later unrelated write carries the stale id", () => {
    // Tab A showed X while localStorage was frozen (tombstone only in its
    // session). Tab B later writes Y to the now-writable shared copy; the
    // write must not carry the stale X, whose entryAt predates the tombstone.
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-x", completedAt: null }],
        entryAt: { "batch-x": 1 },
      })
    )
    sessionStorage.setItem(
      `geldlage.import.dismissed-removed.${STORAGE_ID_1}`,
      JSON.stringify({ version: 1, savedAt: 10, ids: { "batch-x": 10 } })
    )

    writeDismissed(STORAGE_ID_1, [{ id: "batch-y", completedAt: null }])

    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).not.toContain("batch-x")
    expect(ids).toContain("batch-y")
    const written = JSON.parse(
      localStorage.getItem(DISMISSED_KEY_1) ?? "null"
    ) as { entries: Array<{ id: string }> }
    expect(written.entries.map((entry) => entry.id)).not.toContain("batch-x")
  })

  it("does not let a queued dismissal older than a show clear the tombstone", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-a", completedAt: null }],
        entryAt: { "batch-a": 1 },
      })
    )
    sessionStorage.setItem(
      `geldlage.import.dismissed-removed.${STORAGE_ID_1}`,
      JSON.stringify({ version: 1, savedAt: 10, ids: { "batch-a": 10 } })
    )

    // The dismissal was recorded at t=5 (before the show at t=10) and only
    // flushed later; it must not win over the show.
    writeDismissed(STORAGE_ID_1, [{ id: "batch-a", completedAt: null }], 5)

    expect(readDismissed(STORAGE_ID_1)).toEqual([])
  })

  it("does not let a stale queued dismissal rewind a later entryAt", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 7,
        entries: [{ id: "batch-a", completedAt: null }],
        entryAt: { "batch-a": 7 },
      })
    )

    writeDismissed(STORAGE_ID_1, [{ id: "batch-a", completedAt: null }], 5)

    expect(readDismissed(STORAGE_ID_1)).toEqual([
      { id: "batch-a", completedAt: null },
    ])
    const stored = JSON.parse(
      localStorage.getItem(DISMISSED_KEY_1) ?? "null"
    ) as { entryAt: Record<string, number> }
    expect(stored.entryAt["batch-a"]).toBe(7)
  })

  it("does not let a queued show clear a later cross-tab dismissal", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 7,
        entries: [{ id: "batch-a", completedAt: null }],
        entryAt: { "batch-a": 7 },
      })
    )

    // The show happened at t=5; a dismissal at t=7 arrived before the flush.
    removeDismissed(STORAGE_ID_1, "batch-a", 5)

    expect(readDismissed(STORAGE_ID_1)).toEqual([
      { id: "batch-a", completedAt: null },
    ])
  })

  it("filters a stale id carried by a cross-tab write", () => {
    localStorage.setItem(
      DISMISSED_KEY_1,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        entries: [{ id: "batch-x", completedAt: null }],
        entryAt: { "batch-x": 1 },
      })
    )
    // The writing tab cannot see Tab A's show tombstone yet.
    vi.stubGlobal("sessionStorage", throwingStorage())
    writeDismissed(STORAGE_ID_1, [{ id: "batch-y", completedAt: null }])
    expect(
      (
        JSON.parse(localStorage.getItem(DISMISSED_KEY_1) ?? "null") as {
          entries: Array<{ id: string }>
        }
      ).entries.map((entry) => entry.id)
    ).toContain("batch-x")

    // Tab A's frozen-copy tombstone now becomes readable here.
    stubSessionStorage()
    sessionStorage.setItem(
      `geldlage.import.dismissed-removed.${STORAGE_ID_1}`,
      JSON.stringify({ version: 1, savedAt: 10, ids: { "batch-x": 10 } })
    )
    const ids = (readDismissed(STORAGE_ID_1) ?? []).map((entry) => entry.id)
    expect(ids).not.toContain("batch-x")
    expect(ids).toContain("batch-y")
  })

  it("keeps real completion epochs when many loading dismissals exist", () => {
    for (let i = 0; i < 50; i++) {
      writeDismissed(STORAGE_ID_1, [{ id: `loading-${i}`, completedAt: null }])
    }
    writeDismissed(STORAGE_ID_1, [
      { id: "run-1", completedAt: "2026-01-01T10:00:00.000Z" },
    ])
    writeDismissed(STORAGE_ID_1, [
      { id: "run-2", completedAt: "2026-01-01T11:00:00.000Z" },
    ])

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    expect(entries.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(["run-1", "run-2"])
    )
  })

  it("bounds a partial dismissal trim that reserves the null slot", () => {
    for (let i = 0; i < 25; i++) {
      writeDismissed(STORAGE_ID_1, [
        {
          id: `old-${i}`,
          completedAt: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
        },
      ])
    }
    writeDismissed(STORAGE_ID_1, [{ id: "old-null", completedAt: null }])
    // 49 new entries leave exactly one slot for the old union; the reserved
    // null slot must not turn the zero-budget completed slice into "keep all".
    writeDismissed(
      STORAGE_ID_1,
      Array.from({ length: 49 }, (_, i) => ({
        id: `new-${i}`,
        completedAt: new Date(Date.UTC(2026, 0, 2, 10, i)).toISOString(),
      }))
    )

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    expect(entries.map((entry) => entry.id)).toContain("old-null")
    expect(entries.map((entry) => entry.id)).toContain("new-48")
  })

  it("does not evict an unrelated dismissal when re-dismissing an existing id", () => {
    for (let i = 0; i < 50; i++) {
      writeDismissed(STORAGE_ID_1, [
        {
          id: `batch-${i}`,
          completedAt: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
        },
      ])
    }

    writeDismissed(STORAGE_ID_1, [
      {
        id: "batch-25",
        completedAt: "2026-01-01T12:00:00.000Z",
      },
    ])
    writeDismissed(STORAGE_ID_1, [
      {
        id: "batch-25",
        completedAt: "2026-01-01T09:00:00.000Z",
      },
    ])

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    expect(entries.map((entry) => entry.id)).toContain("batch-0")
    expect(entries.find((entry) => entry.id === "batch-25")).toEqual({
      id: "batch-25",
      completedAt: "2026-01-01T12:00:00.000Z",
    })
  })

  it("evicts the oldest persisted dismissals beyond the bounded capacity", () => {
    for (let i = 0; i < 55; i++) {
      writeDismissed(STORAGE_ID_1, [{ id: `batch-${i}`, completedAt: null }])
    }

    const entries = readDismissed(STORAGE_ID_1) ?? []
    expect(entries).toHaveLength(50)
    expect(entries[0]?.id).toBe("batch-5")
    expect(entries.at(-1)?.id).toBe("batch-54")
  })
})

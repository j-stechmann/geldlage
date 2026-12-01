// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { createElement } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { ActiveImportProvider } from "@/components/active-import-provider"
import { DragDropProvider } from "@/components/drag-drop-provider"
import ImportsPage from "@/app/imports/page"
import {
  stubFetch,
  stubLocalStorage,
  stubMatchMedia,
  stubSessionStorage,
} from "./helpers-dom"

beforeEach(() => {
  stubLocalStorage()
  stubSessionStorage()
  stubMatchMedia()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("import drag and drop", () => {
  it("rejects a non-CSV file dropped on the per-page dropzone", async () => {
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: { storageId: "storage-1", active: null, recentOutcomes: [] },
      },
      { url: "/api/imports/history", json: { batches: [] } },
      { url: "/api/imports", method: "POST", json: { batchId: "local" } },
    ])

    render(
      createElement(
        QueryClientProvider,
        {
          client: new QueryClient({
            defaultOptions: { queries: { retry: false, staleTime: 0 } },
          }),
        },
        createElement(
          ActiveImportProvider,
          null,
          createElement(DragDropProvider, null, createElement(ImportsPage))
        )
      )
    )

    const dropzone = (await screen.findByText("CSV-Datei hier ablegen"))
      .parentElement as HTMLElement
    fireEvent.drop(dropzone, {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["pdf"], "rechnung.pdf", { type: "application/pdf" })],
      },
    })

    // The page-level handler now owns the only upload path (the window
    // provider skips an already-default-prevented drop), so it must apply the
    // same extension guard instead of POSTing the PDF.
    await waitFor(() =>
      expect(
        calls.filter(
          (call) =>
            call.url.endsWith("/api/imports") && call.init?.method === "POST"
        )
      ).toHaveLength(0)
    )
  })

  it("uploads once when a drop lands on the per-page dropzone", async () => {
    const { calls } = stubFetch([
      {
        url: "/api/imports/current",
        json: { storageId: "storage-1", active: null, recentOutcomes: [] },
      },
      { url: "/api/imports/history", json: { batches: [] } },
      { url: "/api/imports", method: "POST", json: { batchId: "local" } },
      { url: "/api/imports/local", json: { id: "local", status: "labeling" } },
    ])

    render(
      createElement(
        QueryClientProvider,
        {
          client: new QueryClient({
            defaultOptions: { queries: { retry: false, staleTime: 0 } },
          }),
        },
        createElement(
          ActiveImportProvider,
          null,
          createElement(DragDropProvider, null, createElement(ImportsPage))
        )
      )
    )

    const dropzone = (await screen.findByText("CSV-Datei hier ablegen"))
      .parentElement as HTMLElement
    fireEvent.drop(dropzone, {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["a;b"], "umsatz.csv", { type: "text/csv" })],
      },
    })

    // The local handler prevents the default before the window-level provider
    // sees the event, so the shared drop path must not upload it a second
    // time (the second POST would hit single-flight with a 409).
    await waitFor(() =>
      expect(
        calls.filter(
          (call) =>
            call.url.endsWith("/api/imports") && call.init?.method === "POST"
        )
      ).toHaveLength(1)
    )
  })
})

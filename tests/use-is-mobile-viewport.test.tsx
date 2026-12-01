// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@testing-library/react"
import { useIsMobileViewport } from "@/hooks/use-is-mobile-viewport"

/**
 * Query-aware stub: a real browser evaluates the dock's `(min-width: 768px)`
 * and the overlay hook's query against the same fractional viewport width.
 */
function stubWidth(width: number) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => {
      const min = /min-width:\s*([\d.]+)px/.exec(query)
      const max = /max-width:\s*([\d.]+)px/.exec(query)
      let matches = true
      if (min) matches = width >= Number(min[1])
      if (max) matches = width <= Number(max[1])
      if (query.startsWith("not all")) matches = !matches
      return {
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }
    })
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("useIsMobileViewport", () => {
  it("stays in step with the dock at a fractional breakpoint width", async () => {
    // 767px < width < 768px: the dock already renders its full-screen mobile
    // overlay, so the overlays must consider this viewport mobile too.
    stubWidth(767.5)
    const { result } = renderHook(() => useIsMobileViewport())
    await waitFor(() => expect(result.current).toBe(true))
  })

  it("is not mobile at and above the dock's desktop breakpoint", async () => {
    stubWidth(768)
    const { result } = renderHook(() => useIsMobileViewport())
    await waitFor(() => expect(result.current).toBe(false))
  })
})

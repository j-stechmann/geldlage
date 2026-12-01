// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import type { CSSProperties } from "react"
import { Toaster } from "@/components/ui/sonner"
import { stubMatchMedia } from "./helpers-dom"

afterEach(() => {
  toast.dismiss()
  vi.unstubAllGlobals()
})

describe("Toaster surface styling", () => {
  it("merges caller layout variables with the themed surface tokens", async () => {
    stubMatchMedia(false)
    render(
      <Toaster style={{ "--width": "min(356px, 50vw)" } as CSSProperties} />
    )
    toast.success("test")

    await waitFor(() =>
      expect(document.querySelector("[data-sonner-toaster]")).not.toBeNull()
    )
    const toaster = document.querySelector<HTMLElement>(
      "[data-sonner-toaster]"
    )!
    expect(toaster.style.getPropertyValue("--normal-bg")).toBe("var(--popover)")
    expect(toaster.style.getPropertyValue("--normal-text")).toBe(
      "var(--popover-foreground)"
    )
    expect(toaster.style.getPropertyValue("--normal-border")).toBe(
      "var(--border)"
    )
    expect(toaster.style.getPropertyValue("--border-radius")).toBe(
      "var(--radius)"
    )
    expect(toaster.style.getPropertyValue("--width")).toBe("min(356px, 50vw)")
  })
})

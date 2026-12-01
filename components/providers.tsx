"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useEffect, useMemo, useState, type CSSProperties } from "react"
import { ThemeProvider } from "@/components/theme-provider"
import { DragDropProvider } from "@/components/drag-drop-provider"
import {
  ActiveImportProvider,
  useActiveImport,
} from "@/components/active-import-provider"
import { ImportProgressPill } from "@/components/import-progress-pill"
import { usePanelState } from "@/components/agent/panel-state"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"

/** Below the agent dock's md breakpoint (components/agent/agent-dock.tsx). */
function useIsMobileViewport() {
  // false on the server and during hydration; the effect applies the real
  // value right after mount, avoiding a hydration mismatch on the toaster.
  const [mobile, setMobile] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)")
    const apply = () => setMobile(mq.matches)
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [])
  return mobile
}

/** Keep completion toasts clear of the measured pill and the chat dock. */
function AppToaster() {
  const { activeBatchId } = useActiveImport()
  const { open: dockOpen } = usePanelState()
  const mobile = useIsMobileViewport()
  // Stable identity: the provider re-renders on every 1 Hz counter poll, and a
  // freshly allocated offset would churn Sonner's props without changing them.
  // The CSS variable is published by the pill's ResizeObserver, so a wrapped
  // or zoomed pill lifts the toasts by its real height. +32px is the pill's
  // 16px bottom inset plus a 16px gap above it (184px is the pre-measurement
  // fallback). The horizontal offset mirrors the pill: the dock publishes its
  // rendered width, so a bottom-right toast stays over the page column instead
  // of covering the chat composer while the dock is open.
  const offset = useMemo(
    () => ({
      right: "calc(16px + var(--agent-dock-width, 0px))",
      // Only used by the top-center mobile-dock position: clear the dock's
      // header + close control.
      top: "7rem",
      ...(activeBatchId
        ? { bottom: "calc(var(--import-pill-height, 184px) + 32px)" }
        : {}),
    }),
    [activeBatchId]
  )
  return (
    <Toaster
      richColors
      // The mobile dock is a full-screen overlay above the pill; a bottom
      // toast would cover its composer. Keep notifications at the top while
      // it is open, and on the usual bottom-right stack otherwise.
      position={mobile && dockOpen ? "top-center" : "bottom-right"}
      // Cap the fixed 356px Sonner width to the remaining page column so a
      // wide dock cannot push the toast's left edge off-screen.
      style={
        {
          "--width":
            "min(356px, calc(100vw - 2rem - var(--agent-dock-width, 0px)))",
        } as CSSProperties
      }
      offset={offset}
      mobileOffset={offset}
    />
  )
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5_000,
            refetchOnWindowFocus: false,
          },
        },
      })
  )

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delay={200}>
          <ActiveImportProvider>
            <DragDropProvider>
              {children}
              <ImportProgressPill />
              <AppToaster />
            </DragDropProvider>
          </ActiveImportProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  )
}

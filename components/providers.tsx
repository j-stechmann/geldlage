"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useMemo, useState } from "react"
import { ThemeProvider } from "@/components/theme-provider"
import { DragDropProvider } from "@/components/drag-drop-provider"
import {
  ActiveImportProvider,
  useActiveImport,
} from "@/components/active-import-provider"
import { ImportProgressPill } from "@/components/import-progress-pill"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"

/** Keep completion toasts above the measured progress pill. */
function AppToaster() {
  const { activeBatchId } = useActiveImport()
  // Stable identity: the provider re-renders on every 1 Hz counter poll, and a
  // freshly allocated offset would churn Sonner's props without changing them.
  // The CSS variable is published by the pill's ResizeObserver, so a wrapped
  // or zoomed pill lifts the toasts by its real height. +32px is the pill's
  // 16px bottom inset plus a 16px gap above it (184px is the pre-measurement
  // fallback).
  const offset = useMemo(
    () =>
      activeBatchId
        ? {
            bottom: "calc(var(--import-pill-height, 184px) + 32px)",
            right: 16,
          }
        : undefined,
    [activeBatchId]
  )
  return (
    <Toaster
      richColors
      position="bottom-right"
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

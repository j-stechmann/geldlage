"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState } from "react"
import { ThemeProvider } from "@/components/theme-provider"
import { DragDropProvider } from "@/components/drag-drop-provider"
import {
  ActiveImportProvider,
  useActiveImport,
} from "@/components/active-import-provider"
import { ImportProgressPill } from "@/components/import-progress-pill"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"

/** Keep completion toasts above the progress pill (full-width on mobile). */
function AppToaster() {
  const { activeBatchId } = useActiveImport()
  const offset = activeBatchId ? { bottom: 190, right: 16 } : undefined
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

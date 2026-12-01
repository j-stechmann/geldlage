import * as React from "react"

/** Below the agent dock's md breakpoint (components/agent/agent-dock.tsx). */
export function useIsMobileViewport() {
  // false on the server and during hydration; the effect applies the real
  // value right after mount, avoiding a hydration mismatch on the overlays.
  const [mobile, setMobile] = React.useState(false)
  React.useEffect(() => {
    // Exact complement of the dock's `(min-width: 768px)` query. A narrower
    // `max-width` leaves a fractional-pixel gap where the dock is already the
    // full-screen overlay but this hook still reports "not mobile", keeping
    // the pill mounted behind it (and toasts in the composer's corner).
    const mq = window.matchMedia("not all and (min-width: 768px)")
    const apply = () => setMobile(mq.matches)
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [])
  return mobile
}

import * as React from "react"

/** Below the agent dock's md breakpoint (components/agent/agent-dock.tsx). */
export function useIsMobileViewport() {
  // false on the server and during hydration; the effect applies the real
  // value right after mount, avoiding a hydration mismatch on the overlays.
  const [mobile, setMobile] = React.useState(false)
  React.useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)")
    const apply = () => setMobile(mq.matches)
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [])
  return mobile
}

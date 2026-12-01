import * as React from "react"

/**
 * Re-render once a minute while `enabled` so relative ages (e.g. "vor 5 Min.")
 * keep advancing on a terminal card that stays visible after polling stopped.
 */
export function useMinuteTick(enabled: boolean) {
  const [, force] = React.useState(0)
  React.useEffect(() => {
    if (!enabled) return
    const timer = setInterval(() => force((value) => value + 1), 60_000)
    return () => clearInterval(timer)
  }, [enabled])
}

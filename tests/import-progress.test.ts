import { describe, expect, it } from "vitest"
import { importProgressPercent, missingLabelCount } from "@/lib/import/progress"

describe("missingLabelCount", () => {
  it("counts failed and exhausted-pending rows as missing", () => {
    expect(missingLabelCount({ labelsTotal: 10, labelsDone: 7 })).toBe(3)
    expect(missingLabelCount({ labelsTotal: 10, labelsDone: 10 })).toBe(0)
    // Clamp a drifting counter rather than render a negative count.
    expect(missingLabelCount({ labelsTotal: 3, labelsDone: 4 })).toBe(0)
  })
})

describe("importProgressPercent", () => {
  it("stays below 100 while work remains and hits 100 on completion", () => {
    expect(importProgressPercent(0, 0)).toBe(0)
    expect(importProgressPercent(999, 1000)).toBe(99)
    expect(importProgressPercent(1000, 1000)).toBe(100)
  })

  it("stays at 99 for a fully processed batch that is still active", () => {
    // All rows can be labeled/failed one tick before the worker marks the
    // batch `completed`; the active bar must not read 100 %.
    expect(importProgressPercent(1000, 1000, false)).toBe(99)
    expect(importProgressPercent(1001, 1000, false)).toBe(99)
  })
})

import { describe, it, expect, afterEach, vi } from "vitest"
import { createLlmDeadline } from "@/lib/llm/deadline"
import { isTimeoutError } from "@/lib/llm/sse"

describe("createLlmDeadline", () => {
  afterEach(() => vi.useRealTimers())

  it("does not abort before arm, even after the budget elapses", () => {
    vi.useFakeTimers()
    const deadline = createLlmDeadline(1000)

    vi.advanceTimersByTime(5000)

    expect(deadline.signal.aborted).toBe(false)
    deadline.clear()
  })

  it("aborts with a TimeoutError once armed", () => {
    vi.useFakeTimers()
    const deadline = createLlmDeadline(1000)
    deadline.arm()

    vi.advanceTimersByTime(999)
    expect(deadline.signal.aborted).toBe(false)

    vi.advanceTimersByTime(1)
    expect(deadline.signal.aborted).toBe(true)
    expect(isTimeoutError(deadline.signal.reason)).toBe(true)
    deadline.clear()
  })

  it("arm is idempotent and does not restart the budget", () => {
    vi.useFakeTimers()
    const deadline = createLlmDeadline(1000)
    deadline.arm()

    vi.advanceTimersByTime(600)
    deadline.arm()
    vi.advanceTimersByTime(400)

    expect(deadline.signal.aborted).toBe(true)
    deadline.clear()
  })

  it("clear cancels the pending abort; a later arm is a no-op", () => {
    vi.useFakeTimers()
    const deadline = createLlmDeadline(1000)
    deadline.arm()
    deadline.clear()

    vi.advanceTimersByTime(5000)
    expect(deadline.signal.aborted).toBe(false)

    deadline.arm()
    vi.advanceTimersByTime(5000)
    expect(deadline.signal.aborted).toBe(false)
  })
})

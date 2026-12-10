import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { resetConfigCache } from "@/lib/config"
import { streamAgentChat } from "@/lib/agent/chat-client"
import { isTimeoutError } from "@/lib/llm/sse"
import type { ChatStreamEvent } from "@/lib/agent/tool-call-accumulator"

const encoder = new TextEncoder()

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

async function collect(
  events: AsyncGenerator<ChatStreamEvent>
): Promise<ChatStreamEvent[]> {
  const out: ChatStreamEvent[] = []
  for await (const ev of events) out.push(ev)
  return out
}

/** A response whose body errors with the fetch signal's abort reason. */
function signalBoundResponse(
  signal: AbortSignal,
  contentType = "text/event-stream",
  firstFrame?: string
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (firstFrame) controller.enqueue(encoder.encode(firstFrame))
        signal.addEventListener(
          "abort",
          () => controller.error(signal.reason),
          { once: true }
        )
      },
    }),
    { status: 200, headers: { "Content-Type": contentType } }
  )
}

describe("streamAgentChat completion deadline", () => {
  beforeEach(() => {
    process.env.LLM_TIMEOUT_MS = "1000"
    resetConfigCache()
  })

  afterEach(() => {
    delete process.env.LLM_TIMEOUT_MS
    resetConfigCache()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("does not charge queue/connect time against the deadline", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                // Headers resolve immediately; the first frame (generation
                // start) only lands well past the 1 s budget.
                setTimeout(() => {
                  controller.enqueue(
                    encoder.encode(
                      frame({ choices: [{ delta: { content: "Hallo" } }] }) +
                        "data: [DONE]\n\n"
                    )
                  )
                  controller.close()
                }, 5000)
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } }
          )
      )
    )

    const consuming = collect(
      streamAgentChat([{ role: "user", content: "Hallo?" }])
    )
    await vi.advanceTimersByTimeAsync(5000)

    await expect(consuming).resolves.toEqual([
      { type: "content", text: "Hallo" },
    ])
  })

  it("times out a stream that stalls after its first frame", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) =>
        signalBoundResponse(
          init?.signal as AbortSignal,
          "text/event-stream",
          frame({ choices: [{ delta: { content: "Hal" } }] })
        )
      )
    )

    const failure = collect(
      streamAgentChat([{ role: "user", content: "Hallo?" }])
    )
      .then(() => null)
      .catch((err) => err)
    // let the first frame through so the deadline is armed before advancing
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)

    const err = await failure
    expect(isTimeoutError(err)).toBe(true)
  })

  it("keeps caller cancellation distinct from a timeout", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) =>
        signalBoundResponse(
          init?.signal as AbortSignal,
          "text/event-stream",
          frame({ choices: [{ delta: { content: "Hal" } }] })
        )
      )
    )

    const ac = new AbortController()
    const failure = collect(
      streamAgentChat([{ role: "user", content: "Hallo?" }], {
        signal: ac.signal,
      })
    )
      .then(() => null)
      .catch((err) => err)
    await vi.advanceTimersByTimeAsync(0)

    ac.abort()

    const err = await failure
    expect((err as Error).name).toBe("AbortError")
    expect(isTimeoutError(err)).toBe(false)
  })

  it("propagates a non-streaming fallback timeout instead of an empty answer", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) =>
        signalBoundResponse(init?.signal as AbortSignal, "application/json")
      )
    )

    const failure = collect(
      streamAgentChat([{ role: "user", content: "Hallo?" }])
    )
      .then(() => null)
      .catch((err) => err)
    await vi.advanceTimersByTimeAsync(1000)

    const err = await failure
    expect(isTimeoutError(err)).toBe(true)
  })
})

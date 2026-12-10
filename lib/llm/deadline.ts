/**
 * Completion deadline shared by both llama-server chat consumers: the label
 * path (lib/llm/client.ts) and the agent chat path (lib/agent/chat-client.ts).
 *
 * The clock arms explicitly via `arm()` instead of starting at construction:
 * both consumers call it on the first response frame, so time spent queued
 * behind llama-server's single slot (and connection setup) does not eat into
 * the generation budget. Before arming, the request is bounded by undici's
 * fixed 300 s header/body timers, exactly as it was when this deadline
 * started at send time.
 *
 * Aborting with a DOMException named "TimeoutError" mirrors
 * AbortSignal.timeout(), keeping isTimeoutError() (lib/llm/sse.ts) and the
 * consumers' error taxonomy unchanged.
 */
export interface LlmDeadline {
  /** Pass to fetch(); aborts when the armed deadline expires. */
  readonly signal: AbortSignal
  /** Start the completion clock. Idempotent; no-op after clear(). */
  arm(): void
  /** Cancel the clock (does not abort). Idempotent. */
  clear(): void
}

/**
 * A manually armed deadline. The timer is a total budget, not an idle
 * timeout: once armed it runs to completion regardless of how many frames
 * arrive, so a slow stream cannot extend it.
 */
export function createLlmDeadline(ms: number): LlmDeadline {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | null = null
  let cleared = false

  const arm = (): void => {
    if (cleared || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      controller.abort(
        new DOMException(`LLM request timed out after ${ms}ms`, "TimeoutError")
      )
    }, ms)
  }

  const clear = (): void => {
    cleared = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  return { signal: controller.signal, arm, clear }
}

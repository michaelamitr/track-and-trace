// HTTP to the three services, with the scanner's retry rule (AC-07): a 500, a 503 or a network error
// (including a timeout) is resent unchanged, the same body and so the same eventId, after a
// short growing pause, up to a limit.

export type Clock = {
  now(): number
  sleep(ms: number): Promise<void>
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
}

export type RetryPolicy = {
  /** Total attempts, the first one included. */
  maxAttempts: number
  /** Pause before the 2nd attempt; doubled before each further one. */
  baseDelayMs: number
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 250 }
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000

export type HttpResult = {
  /** null: no response (network error or timeout). */
  status: number | null
  body: unknown
  error?: string
}

export type SendResult = HttpResult & { attempts: number }

export type RetryNotice = {
  attempt: number
  maxAttempts: number
  reason: string
  pauseMs: number
}

async function request(
  method: 'GET' | 'POST',
  url: string,
  body: unknown,
  timeoutMs: number,
): Promise<HttpResult> {
  try {
    const response = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let parsed: unknown = text
    try {
      parsed = text === '' ? null : JSON.parse(text)
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body: parsed }
  } catch (error) {
    return { status: null, body: null, error: describeNetworkError(error) }
  }
}

function describeNetworkError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timeout'
    const cause = (error as { cause?: { code?: string } }).cause
    return cause?.code ?? error.message
  }
  return String(error)
}

export function getJson(url: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<HttpResult> {
  return request('GET', url, undefined, timeoutMs)
}

export function isRetryable(result: HttpResult): boolean {
  // Both APIs document 500 and 503 as safe to retry with the same request: a resent scan is a
  // duplicate counted once (R1), a resent registration returns the existing shipment.
  return result.status === null || result.status === 500 || result.status === 503
}

/** POST the same body until it is not retryable or the attempts are used up. */
export async function postWithRetry(
  url: string,
  body: unknown,
  options: {
    retry: RetryPolicy
    clock: Clock
    timeoutMs?: number
    onRetry?: (notice: RetryNotice) => void
  },
): Promise<SendResult> {
  const { retry, clock } = options
  const maxAttempts = Math.max(1, retry.maxAttempts)
  for (let attempt = 1; ; attempt++) {
    const result = await request('POST', url, body, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    if (!isRetryable(result) || attempt >= maxAttempts) return { ...result, attempts: attempt }
    const pauseMs = retry.baseDelayMs * 2 ** (attempt - 1)
    options.onRetry?.({
      attempt,
      maxAttempts,
      reason: result.status === null ? `network error (${result.error})` : String(result.status),
      pauseMs,
    })
    await clock.sleep(pauseMs)
  }
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path
}

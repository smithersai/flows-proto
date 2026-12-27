/** Only these fixed, non-sensitive diagnostics may appear on the admin health card. */
export class AdminReadError extends Error {}

/**
 * Admin cards need complete JSON. Keep the deadline armed through the body,
 * unlike the streaming proxy, and settle even if a binding ignores abort.
 */
export const readAdminObject = async (
  fetchResponse: (signal: AbortSignal) => Promise<Response>,
  timeoutMs = 20_000
): Promise<Record<string, unknown>> => {
  const controller = new AbortController()
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new AdminReadError("read timed out.")), { once: true })
  })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const read = async () => {
    const response = await fetchResponse(controller.signal)
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new AdminReadError(`answered HTTP ${response.status}.`)
    }
    const body: unknown = await response.json().catch(() => undefined)
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new AdminReadError("did not return a JSON object.")
    }
    return body as Record<string, unknown>
  }
  try {
    return await Promise.race([read(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

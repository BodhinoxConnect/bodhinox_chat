export class BodyTooLargeError extends Error { readonly status = 413; constructor() { super('Request body exceeds the allowed size') } }
/** The body did not finish arriving within readBoundedBody's `timeoutMs`. */
export class BodyTimeoutError extends Error { readonly status = 408; constructor() { super('Request body took too long'); this.name = 'BodyTimeoutError' } }
/** Reads the body up to `limit` bytes. With `timeoutMs`, the whole read must finish in that time (a client that trickles bytes cannot hold the caller longer). */
export async function readBoundedBody(request: Request, limit: number, timeoutMs?: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get('content-length')) > limit) throw new BodyTooLargeError()
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let length = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = timeoutMs === undefined ? null
    : new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BodyTimeoutError()), timeoutMs) })
  try {
    while (true) {
      const next = await (deadline ? Promise.race([reader.read(), deadline]) : reader.read())
      if (next.done) break
      length += next.value.byteLength
      if (length > limit) { await reader.cancel(); throw new BodyTooLargeError() }
      chunks.push(next.value)
    }
  } catch (error) {
    if (error instanceof BodyTimeoutError) void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
  }
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength }
  return result
}

// POST /api/hooks/in/<token>: an incoming webhook link (v1.2-d). Server to server: the token in the address is the
// only credential, so there is no Origin or CSRF check (src/proxy.ts lets it through). Answers 202 once the receipt
// and its job are committed; the work runs in the worker (src/lib/integrations/incoming-hooks/job.ts). An unknown,
// malformed or disabled link and the switched-off feature all answer the same 404. Never log the token, the URL,
// the body or a mapped value.

import { idempotencyKeyOf } from '@/lib/api/v1/start-flow';
import {
  HOOK_LIMIT_PER_IP, HOOK_LIMIT_PER_MINUTE, HOUR_MS, incomingHooksEnabled, MAX_BODY_BYTES, TOKEN_RE,
} from '@/lib/integrations/incoming-hooks/config';
import { receiveHookPost, resolveHookByToken } from '@/lib/integrations/incoming-hooks/receive';
import { checkLocalRateLimit, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { requestIpKey } from '@/lib/auth/request-ip';

export const runtime = 'nodejs';

const answer = (body: Record<string, unknown>, status: number) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const notFound = () => answer({ error: 'Not found' }, 404);
const tooLarge = () => answer({ error: 'payload_too_large' }, 413);

/** The body as bytes, or null once it passes the cap. */
async function readCapped(request: Request): Promise<Buffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) return Buffer.concat(chunks);
    bytes += item.value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(item.value);
  }
}

/** The posted fields, or null when the body is not a JSON object. The first value of a repeated form field wins. */
function parseBody(type: string, text: string): Record<string, unknown> | null {
  if (type === 'application/json') {
    try {
      const value: unknown = JSON.parse(text);
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) if (!(key in out)) out[key] = value;
  return out;
}

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!incomingHooksEnabled()) return notFound();
  const { token } = await params;
  if (!TOKEN_RE.test(token)) return notFound();
  const perIp = checkLocalRateLimit(`hookIp:${requestIpKey(request)}`, HOOK_LIMIT_PER_IP);
  if (!perIp.success) return rateLimitResponse(perIp);
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return tooLarge();
  try {
    const raw = await readCapped(request);
    if (!raw) return tooLarge();
    const hook = await resolveHookByToken(token);
    if (!hook) return notFound();
    const perMinute = await checkRateLimit(`hookMin:${hook.hookId}`, HOOK_LIMIT_PER_MINUTE);
    if (!perMinute.success) return rateLimitResponse(perMinute);
    const perHour = await checkRateLimit(`hookHour:${hook.hookId}`, { limit: hook.hourlyCap, windowMs: HOUR_MS });
    if (!perHour.success) return rateLimitResponse(perHour);

    const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json' && type !== 'application/x-www-form-urlencoded') return answer({ error: 'unsupported_content_type' }, 415);
    const body = parseBody(type, raw.toString('utf8'));
    if (!body) return answer({ error: 'invalid_body' }, 400);
    const idempotencyKey = idempotencyKeyOf(request);
    if (idempotencyKey === 'invalid') return answer({ error: 'invalid_idempotency_key' }, 400);

    const result = await receiveHookPost({ hookId: hook.hookId, accountId: hook.accountId, body, idempotencyKey });
    if (result.kind === 'gone') return notFound();
    if (result.kind === 'no_phone') return answer({ error: 'phone_missing' }, 422);
    if (result.kind === 'duplicate') return answer({ received: true, duplicate: true }, 202);
    return answer({ received: true, id: result.id }, 202);
  } catch (error) {
    console.error('[incoming hook] failed', error instanceof Error ? error.name : 'unknown');
    return answer({ error: 'Temporarily unavailable' }, 503);
  }
}

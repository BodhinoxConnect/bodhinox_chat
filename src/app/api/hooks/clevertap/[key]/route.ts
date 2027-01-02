// POST /api/hooks/clevertap/<key> (backlog 276): a CleverTap webhook campaign. Server to server: the secret in the X-Bodhinox-Secret header is
// the credential, so there is no Origin or CSRF check (src/proxy.ts lets it through). CleverTap wants exactly 200 within 3 seconds, so it gets
// it once the receipts and their jobs are committed; a repeat gets it too. A wrong address, a wrong secret and the switched-off feature all
// answer the same 404. Never log the address, the secret, the body or a value of it.
import { requestIpKey } from '@/lib/auth/request-ip';
import {
  clevertapEnabled, HOOK_KEY_RE, HOOK_LIMIT_PER_IP, HOOK_LIMIT_PER_MINUTE, HOOK_MAX_BYTES, HOOK_SECRET_HEADER,
} from '@/lib/integrations/clevertap/config';
import { readClevertapCall, receiveClevertapPost, resolveClevertapHook } from '@/lib/integrations/clevertap/receive';
import { checkLocalRateLimit, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const answer = (body: Record<string, unknown>, status: number) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const notFound = () => answer({ error: 'Not found' }, 404);
const tooLarge = () => answer({ error: 'payload_too_large' }, 413);

/** The body as text, or null once it passes the cap. */
async function readCapped(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (reader) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
    if (bytes > HOOK_MAX_BYTES) { await reader.cancel(); return null; }
    chunks.push(item.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function POST(request: Request, { params }: { params: Promise<{ key: string }> }) {
  if (!clevertapEnabled()) return notFound();
  const { key } = await params;
  const perIp = checkLocalRateLimit(`clevertapIp:${requestIpKey(request)}`, HOOK_LIMIT_PER_IP);
  if (!perIp.success) return rateLimitResponse(perIp);
  const secret = request.headers.get(HOOK_SECRET_HEADER) ?? '';
  if (!HOOK_KEY_RE.test(key) || !secret || secret.length > 200) return notFound();
  if (Number(request.headers.get('content-length')) > HOOK_MAX_BYTES) return tooLarge();
  try {
    // The secret first: nobody else's body is read or parsed.
    const accountId = await resolveClevertapHook(key, secret);
    if (!accountId) return notFound();
    const perMinute = await checkRateLimit(`clevertapMin:${accountId}`, HOOK_LIMIT_PER_MINUTE);
    if (!perMinute.success) return rateLimitResponse(perMinute);
    const raw = await readCapped(request);
    if (raw === null) return tooLarge();
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return answer({ error: 'invalid_body' }, 400); }
    const call = readClevertapCall(body);
    if (!call) return answer({ error: 'invalid_body' }, 400);
    // "Send test webhook" in CleverTap carries made-up people.
    const accepted = await receiveClevertapPost(accountId, call.test ? [] : call.people);
    return answer({ ok: true, accepted, ...(call.test ? { test: true } : {}) }, 200);
  } catch (error) {
    console.error('[clevertap webhook] not recorded', error instanceof Error ? error.name : 'unknown');
    return answer({ error: 'temporarily_unavailable' }, 500);
  }
}

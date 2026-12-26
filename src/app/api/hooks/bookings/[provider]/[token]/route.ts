// POST /api/hooks/bookings/<calendly|zoho>/<token>: a booking made in another app (v2.2-h). Server to server: the
// secret address is the credential, and Calendly also signs the raw body, so there is no Origin or CSRF check. The
// appointment and its jobs are committed before the 200. Never log the token, the address, the body or a mapped value.
//
// A connection that is switched off still receives: bookings it saved before keep moving and cancelling, new ones are
// not saved. An address we do not know answers 410 to Calendly, which then deletes its subscription, and 404 to Zoho.
import {
  externalBookingsEnabled, HOUR_MS, LIMIT_PER_IP, LIMIT_PER_IP_KNOWN, LIMIT_PER_MINUTE, MAX_BODY_BYTES, URL_PROVIDER,
} from '@/lib/integrations/external-bookings/config';
import { mapCalendlyInvitee, verifyCalendlySignature } from '@/lib/integrations/external-bookings/calendly';
import { loadDeliverySettings, processExternalBooking, recordProblem, resolveConnectionByToken } from '@/lib/integrations/external-bookings/receive';
import { mapZohoBooking } from '@/lib/integrations/external-bookings/zoho';
import { TOKEN_RE } from '@/lib/integrations/incoming-hooks/config';
import { hashHookToken } from '@/lib/integrations/incoming-hooks/token';
import { checkLocalRateLimit, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { requestIpKey } from '@/lib/auth/request-ip';

export const runtime = 'nodejs';

const answer = (body: Record<string, unknown>, status: number) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const notFound = () => answer({ error: 'Not found' }, 404);
const tooLarge = () => answer({ error: 'payload_too_large' }, 413);

/**
 * Addresses (hashed) that named a connection since this process started. They have their own, higher per-IP limit, so
 * guesses cannot use it up: the booking apps send every workspace's bookings from a few shared IPs. Each connection also
 * has its own limits below, but those need the body and the database first.
 */
const knownAddresses = new Set<string>();
const MAX_KNOWN = 10_000;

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

/** The posted fields, or null when the body is not an object. The first value of a repeated form field wins. */
function parseBody(form: boolean, text: string): Record<string, unknown> | null {
  if (!form) {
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

export async function POST(request: Request, { params }: { params: Promise<{ provider: string; token: string }> }) {
  if (!externalBookingsEnabled()) return notFound();
  const { provider: app, token } = await params;
  const provider = URL_PROVIDER.get(app);
  if (!provider || !TOKEN_RE.test(token)) return notFound();
  const address = hashHookToken(token);
  const perIp = knownAddresses.has(address)
    ? checkLocalRateLimit(`bookingHookKnownIp:${requestIpKey(request)}`, LIMIT_PER_IP_KNOWN)
    : checkLocalRateLimit(`bookingHookIp:${requestIpKey(request)}`, LIMIT_PER_IP);
  if (!perIp.success) return rateLimitResponse(perIp);
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return tooLarge();
  try {
    const raw = await readCapped(request);
    if (!raw) return tooLarge();
    const connection = await resolveConnectionByToken(token);
    if (!connection) {
      knownAddresses.delete(address);
      return provider === 'calendly' ? answer({ error: 'Gone' }, 410) : notFound();
    }
    if (knownAddresses.size >= MAX_KNOWN) knownAddresses.clear();
    knownAddresses.add(address);
    if (connection.provider !== provider) return notFound();
    const { accountId, connectionId } = connection;
    const perMinute = await checkRateLimit(`bookingHookMin:${connectionId}`, LIMIT_PER_MINUTE);
    if (!perMinute.success) return rateLimitResponse(perMinute);
    const perHour = await checkRateLimit(`bookingHookHour:${connectionId}`, { limit: connection.hourlyCap, windowMs: HOUR_MS });
    if (!perHour.success) return rateLimitResponse(perHour);

    const settings = await loadDeliverySettings(accountId, connectionId);
    if (!settings) return notFound();
    if (provider === 'calendly' && !verifyCalendlySignature(request.headers.get('calendly-webhook-signature'), raw, settings.signingKey ?? '', Date.now()))
      return answer({ error: 'invalid_signature' }, 401);

    const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const form = type === 'application/x-www-form-urlencoded';
    if (type !== 'application/json' && !(form && provider === 'zoho_bookings')) return answer({ error: 'unsupported_content_type' }, 415);
    const body = parseBody(form, raw.toString('utf8'));
    if (!body) return answer({ error: 'invalid_body' }, 400);

    const booking = provider === 'calendly' ? mapCalendlyInvitee(body, settings)
      : mapZohoBooking(body, new URL(request.url).searchParams.get('event'), settings);
    if (booking.kind === 'ignore') return answer({ received: true, ignored: true }, 200);
    // Saying no would only make the app send the same booking again: the settings card shows the reason instead.
    if (booking.kind === 'skip') {
      if (connection.enabled) await recordProblem(accountId, connectionId, booking.reason);
    } else await processExternalBooking({ accountId, connectionId, booking });
    return answer({ received: true }, 200);
  } catch (error) {
    console.error('[external booking] failed', error instanceof Error ? error.name : 'unknown');
    return answer({ error: 'Temporarily unavailable' }, 503);
  }
}

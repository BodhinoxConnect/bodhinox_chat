// POST /api/mobile/handoff/complete — the hand-off page only (/m/handoff/<code>), in two steps:
//   { step: 'start', purpose, code }          the button: spends the code, sets the hand-off cookies (15 minutes) -> { csrf }
//   { step: 'finish', purpose, ... }          with the cookie and x-csrf-token: connects -> { ok: true, pin? }
//       meta_ads:         accessToken
//       whatsapp_signup:  code, waba_id, phone_number_id, pin?; or config_id, pin after pinMismatch / pinLocked
//       integration:      shop (Shopify); environment, create_as (Salesforce) -> { url }: the provider's sign-in page. Its
//                         answer goes to the provider's callback, which connects (src/lib/mobile/handoff-callback.ts).
//       pin in the answer: the two-step PIN the server just set on the number, for the page to show once.
// The proxy lets this exact path through without looking at a website sign-in, and nothing here reads one: the member and
// the workspace always come from the stored hand-off.
// 404 handoff_disabled; 410 / 401 handoff_ended (also a wrong CSRF value); 403 wrong Origin, not an admin, demo_workspace,
// ip_not_allowed; 402 not_available; the rest as POST /api/meta-ads/connect and POST /api/whatsapp/embedded-signup.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readBoundedBody } from '@/lib/api/bounded-body';
import { assertCsrf, assertOrigin, hashToken } from '@/lib/auth/csrf';
import { readCookie } from '@/lib/auth/cookies';
import { ipAllowedForSession } from '@/lib/auth/ip-allowlist';
import { requestIp, requestIpKey } from '@/lib/auth/request-ip';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { metaAdsConnectLimit, metaAdsConnectRefusal } from '@/lib/meta-ads/connect-checks';
import { startConnection } from '@/lib/meta-ads/connection';
import { actorOf, metaAdsRouteError, notEnabledResponse } from '@/lib/meta-ads/http';
import { mobileHandoffEnabled } from '@/lib/mobile/config';
import { integrationConfigured, integrationLimit, integrationRefusal, startIntegration } from '@/lib/mobile/handoff-integrations';
import {
  actorOfCode, actorOfCookie, finishHandoff, HANDOFF_PURPOSES, handoffCookieName, handoffCsrf, setHandoffCookies, spendCode,
} from '@/lib/mobile/handoff';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { embeddedSignupAnswer, embeddedSignupLimit, embeddedSignupRefusal } from '@/lib/whatsapp/embedded-signup-request';

export const runtime = 'nodejs';
/** Per address, before any look-up. A code has 256 bits, so this only bounds the work. */
const IP_LIMIT = { limit: 60, windowMs: 15 * 60_000 };
const HEADERS = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
const finish = z.literal('finish'), whatsapp = z.literal('whatsapp_signup');
/** Checked in full by embeddedSignupAnswer. */
const field = z.string().max(2048);
const Body = z.union([
  z.object({ step: z.literal('start'), purpose: z.enum(HANDOFF_PURPOSES), code: z.string().max(100) }).strict(),
  z.object({ step: finish, purpose: z.literal('meta_ads'), accessToken: z.string().trim().min(1).max(4096) }).strict(),
  z.object({ step: finish, purpose: whatsapp, code: field, waba_id: field, phone_number_id: field, pin: field.optional() }).strict(),
  z.object({ step: finish, purpose: whatsapp, config_id: field, pin: field }).strict(),
  z.object({ step: finish, purpose: z.literal('integration'), shop: field.optional(), environment: field.optional(), create_as: field.optional() }).strict(),
]);

const refuse = (error: string, status: number) => NextResponse.json({ error }, { status, headers: HEADERS });

export async function POST(request: Request) {
  try {
    if (!mobileHandoffEnabled()) return refuse('handoff_disabled', 404);
    assertOrigin(request);
    const limit = await checkRateLimit(`mobileHandoffComplete:${requestIpKey(request)}`, IP_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const raw = await readBoundedBody(request, 8192).then((bytes) => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null);
    const parsed = Body.safeParse(raw);
    if (!parsed.success) return refuse('invalid_request', 400);
    const body = parsed.data;

    const cookie = readCookie(request, handoffCookieName('api'));
    const handoff = body.step === 'start' ? await actorOfCode(body.code, body.purpose) : await actorOfCookie(cookie, body.purpose);
    if (!handoff) return refuse('handoff_ended', body.step === 'start' ? 410 : 401);
    if (body.step === 'finish') {
      try { assertCsrf(request, hashToken(handoffCsrf(cookie!))); }
      // Mostly a newer address opened in the same browser: its cookie replaced this page's, so this page has ended.
      catch { return refuse('handoff_ended', 401); }
    }
    if (!(await ipAllowedForSession(handoff.accountId, requestIp(request)))) return refuse('ip_not_allowed', 403);

    const ads = body.purpose === 'meta_ads', { provider } = handoff;
    if (ads && !metaAdsConfig()) return notEnabledResponse();
    if (provider && !integrationConfigured(provider)) return refuse('not_available', 503);
    const actor = actorOf(handoff);
    // Also before the code is spent, so nobody signs in at Facebook for nothing.
    const refused = await (provider ? integrationRefusal(handoff, provider) : ads ? metaAdsConnectRefusal(actor) : embeddedSignupRefusal(actor));
    if (refused) return refused;

    if (body.step === 'start') {
      const value = await spendCode(handoff, requestIp(request));
      if (!value) return refuse('handoff_ended', 410);
      const response = NextResponse.json({ csrf: handoffCsrf(value) }, { headers: HEADERS });
      setHandoffCookies(response, value, handoff.purpose);
      return response;
    }
    const limited = await (provider ? integrationLimit(handoff, provider) : ads ? metaAdsConnectLimit(actor) : embeddedSignupLimit(actor));
    if (limited) return limited;
    if (body.purpose === 'integration') {
      const started = provider && await startIntegration(handoff, provider, body);
      if (!started) return refuse(provider === 'shopify' ? 'invalid_shop' : 'invalid_request', 400);
      const response = NextResponse.json({ url: started.url }, { headers: HEADERS });
      started.setCookie(response);
      return response;
    }
    let pin: string | null = null;
    if (body.purpose === 'meta_ads') await startConnection(actor, body.accessToken);
    else {
      const answer = await embeddedSignupAnswer(actor, body);
      if (!answer.ok) return answer;
      ({ pin } = await answer.json() as { pin: string | null });
    }
    // Connected, and a PIN can be shown only now: failing to close the hand-off must not hide either.
    const close = () => finishHandoff(handoff);
    await close().catch(close).catch((error: unknown) => console.error('[mobile-handoff] not closed', error instanceof Error ? error.name : 'unknown'));
    const response = NextResponse.json({ ok: true, ...(pin ? { pin } : {}) }, { headers: HEADERS });
    setHandoffCookies(response, '', handoff.purpose);
    return response;
  } catch (error) {
    // The page never shows a plan or a way to buy one, so neither does the answer.
    if (error instanceof PlanLimitError) return refuse('not_available', 402);
    return metaAdsRouteError(error);
  }
}

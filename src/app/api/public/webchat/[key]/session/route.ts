// POST /api/public/webchat/<key>/session  { page_url, referrer?, website?, time_zone? }  (v1.2-w2)
//   Opens or resumes a visit. No or unknown bearer token: a new visitor, answered once with its
//   token (201 { visitor_token, has_chat:false }). Known token: 200 { has_chat }. page_url must be
//   http(s) on the widget's allowed domains (hygiene for honest browsers; frame-ancestors in w4 is the
//   enforcement). A filled honeypot (`website`) gets a success-shaped answer and nothing is written.
//   Anonymous: Origin is checked here. Off: 404 first thing.
//   left-c: time_zone (the device's) only gives the visit a country when the network does not; a missing or wrong one is
//   ignored, and it is never stored or logged.
//   v1.5-j: while WEBCHAT_AI_ENABLED is on and the widget's AI replies are on, both answers add `page_agent`
//   { greeting, starters } when one of the widget's page rules matches page_url and has a greeting or starters. The
//   rule is matched here from the widget key's own rules; agent ids and patterns never reach the browser.
import { assertOrigin } from '@/lib/auth/csrf';
import { countryOf } from '@/lib/geo/country';
import { countryOfTimeZone } from '@/lib/geo/time-zone-country';
import { classifyUserAgent } from '@/lib/webchat/device';
import { openSession, WebchatPublicError } from '@/lib/webchat/ingest';
import { limitSessionIp, limitSessionVisitor } from '@/lib/webchat/limits';
import { pickPageRule, publicPageAgent } from '@/lib/webchat/agent-rules';
import { webchatAiEnabled } from '@/lib/webchat/config';
import { parsePageUrl, referrerHost } from '@/lib/webchat/page-url';
import { widgetGate } from '@/lib/webchat/public-config';
import { bearerToken, visitorTokenHash } from '@/lib/webchat/visitor-token';
import { guard, json, notFound, publicError, readBody, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function POST(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    assertOrigin(request);
    const body = await readBody(request);
    if (body === 'too_large') return json({ code: 'too_large' }, 413);
    if (!body) return json({ code: 'invalid' }, 400);
    if (typeof body.website === 'string' && body.website) return json({ has_chat: false });
    const page = parsePageUrl(body.page_url);
    if (!page || (body.referrer !== undefined && body.referrer !== null && typeof body.referrer !== 'string')) throw new WebchatPublicError('invalid');
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    // Per IP before any transaction; the new-visitor / per-visitor limits run inside openSession.
    const limited = await limitSessionIp(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const token = bearerToken(request);
    const tokenHash = token ? visitorTokenHash(token) : null;
    const result = await openSession({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash, page,
      referrerHost: referrerHost(body.referrer),
      client: { ...classifyUserAgent(request.headers.get('user-agent')), country: countryOf(request.headers) ?? countryOfTimeZone(body.time_zone) },
      limit: (creating) => limitSessionVisitor(request, gate.widgetId, tokenHash, creating) });
    const pageAgent = webchatAiEnabled() && gate.aiReplies
      ? publicPageAgent(pickPageRule(gate.agentRules, page.pageUrl, gate.allowedDomains)) : null;
    const extra = pageAgent ? { page_agent: pageAgent } : {};
    return result.visitorToken
      ? json({ visitor_token: result.visitorToken, has_chat: false, ...extra }, 201)
      : json({ has_chat: result.hasChat, ...extra });
  } catch (error) {
    return publicError(error, 'session');
  }
}

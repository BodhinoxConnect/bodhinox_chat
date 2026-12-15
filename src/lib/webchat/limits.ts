// V1.2 website chat (v1.2-w2): rate limits of the public visitor API. Each helper runs its checks in
// order and returns the first failing result, or null. GET config, GET messages and POST read count
// per process (checkLocalRateLimit: no database write per poll); POST session and POST messages share
// the count across processes (checkRateLimit). Keys are `webchat:<scope>:<widgetId>:<ip | token hash>`
// and hashed again before storage (rateLimitStorageKey): no raw IP or token is stored.
import {
  checkLocalRateLimit, checkRateLimit, clientIpOf, RATE_LIMITS, type RateLimitOptions, type RateLimitResult,
} from '@/lib/rate-limit';

type Check = [key: string, options: RateLimitOptions];

const key = (scope: string, widgetId: string, who: string) => `webchat:${scope}:${widgetId}:${who}`;

function firstLocal(checks: Check[]): RateLimitResult | null {
  for (const [k, options] of checks) {
    const result = checkLocalRateLimit(k, options);
    if (!result.success) return result;
  }
  return null;
}

async function firstShared(checks: Check[]): Promise<RateLimitResult | null> {
  for (const [k, options] of checks) {
    const result = await checkRateLimit(k, options);
    if (!result.success) return result;
  }
  return null;
}

/** Every route, before the widget is looked up: a per-IP burst per process. */
export function limitBurst(request: Request): RateLimitResult | null {
  return firstLocal([[key('burst', '-', clientIpOf(request)), RATE_LIMITS.webchatIpBurst]]);
}

/** GET config: 120/min per IP, per process. */
export function limitConfig(request: Request, widgetId: string): RateLimitResult | null {
  return firstLocal([[key('config', widgetId, clientIpOf(request)), RATE_LIMITS.webchatConfigIp]]);
}

/** POST session: 30/min per IP; a new visitor 120/hour per IP and 5,000/hour per widget; 30/hour per visitor. */
export function limitSession(request: Request, widgetId: string, tokenHash: string | null, creatingVisitor: boolean): Promise<RateLimitResult | null> {
  const ip = clientIpOf(request);
  const checks: Check[] = [[key('session-ip', widgetId, ip), RATE_LIMITS.webchatSessionIp]];
  if (creatingVisitor) {
    checks.push([key('new-visitor-ip', widgetId, ip), RATE_LIMITS.webchatNewVisitorIp]);
    checks.push([key('new-visitor', widgetId, 'widget'), RATE_LIMITS.webchatNewVisitorWidget]);
  } else if (tokenHash) {
    checks.push([key('session-visitor', widgetId, tokenHash), RATE_LIMITS.webchatSessionVisitor]);
  }
  return firstShared(checks);
}

/** POST messages: 20/min and 300/day per visitor, 120/min per IP, 1,200/min per widget. */
export function limitMessage(request: Request, widgetId: string, tokenHash: string): Promise<RateLimitResult | null> {
  return firstShared([
    [key('message-visitor', widgetId, tokenHash), RATE_LIMITS.webchatMessageVisitor],
    [key('message-visitor-day', widgetId, tokenHash), RATE_LIMITS.webchatMessageVisitorDay],
    [key('message-ip', widgetId, clientIpOf(request)), RATE_LIMITS.webchatMessageIp],
    [key('message-widget', widgetId, 'widget'), RATE_LIMITS.webchatMessageWidget],
  ]);
}

/** GET messages: 60/min per visitor and 600/min per IP, per process. */
export function limitPoll(request: Request, widgetId: string, tokenHash: string): RateLimitResult | null {
  return firstLocal([
    [key('poll-visitor', widgetId, tokenHash), RATE_LIMITS.webchatPollVisitor],
    [key('poll-ip', widgetId, clientIpOf(request)), RATE_LIMITS.webchatPollIp],
  ]);
}

/** POST read: 60/min per visitor, per process. */
export function limitRead(widgetId: string, tokenHash: string): RateLimitResult | null {
  return firstLocal([[key('read', widgetId, tokenHash), RATE_LIMITS.webchatPollVisitor]]);
}

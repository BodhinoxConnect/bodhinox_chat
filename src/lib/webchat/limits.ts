// V1.2 website chat (v1.2-w2): rate limits of the public visitor API. Each helper runs its checks in
// order and returns the first failing result, or null. GET config, GET messages and POST read count
// per process (checkLocalRateLimit: no database write per poll); POST session and POST messages share
// the count across processes (checkRateLimit). Keys are `webchat:<scope>:<widgetId>:<ip | token hash>`
// and hashed again before storage (rateLimitStorageKey): no raw IP or token is stored.
import { requestIpKey } from '@/lib/auth/request-ip';
import {
  checkLocalRateLimit, checkRateLimit, RATE_LIMITS, type RateLimitOptions, type RateLimitResult,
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
  return firstLocal([[key('burst', '-', requestIpKey(request)), RATE_LIMITS.webchatIpBurst]]);
}

/** GET config: 120/min per IP, per process. */
export function limitConfig(request: Request, widgetId: string): RateLimitResult | null {
  return firstLocal([[key('config', widgetId, requestIpKey(request)), RATE_LIMITS.webchatConfigIp]]);
}

/**
 * POST session, in the route before any transaction: 30/min per IP. Runs alone and first, so a
 * flood from one IP costs one counter and no worker transaction.
 */
export function limitSessionIp(request: Request, widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([[key('session-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatSessionIp]]);
}

/** POST session, once the token is resolved: a new visitor 120/hour per IP and 5,000/hour per widget; a known visitor 30/hour. */
export function limitSessionVisitor(request: Request, widgetId: string, tokenHash: string | null, creatingVisitor: boolean): Promise<RateLimitResult | null> {
  if (creatingVisitor) {
    return firstShared([
      [key('new-visitor-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatNewVisitorIp],
      [key('new-visitor', widgetId, 'widget'), RATE_LIMITS.webchatNewVisitorWidget],
    ]);
  }
  return tokenHash ? firstShared([[key('session-visitor', widgetId, tokenHash), RATE_LIMITS.webchatSessionVisitor]]) : Promise.resolve(null);
}

/**
 * POST messages, in the route before any transaction: 120/min per IP. Runs alone and first: an
 * anonymous client with made-up tokens touches only this counter.
 */
export function limitMessageIp(request: Request, widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([[key('message-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatMessageIp]]);
}

/**
 * POST messages, only after the bearer token matched a visitor: 20/min and 300/day per visitor,
 * 1,200/min per widget. An unknown token never reaches these (no per-token rows, no widget budget spent).
 */
export function limitMessageVisitor(widgetId: string, tokenHash: string): Promise<RateLimitResult | null> {
  return firstShared([
    [key('message-visitor', widgetId, tokenHash), RATE_LIMITS.webchatMessageVisitor],
    [key('message-visitor-day', widgetId, tokenHash), RATE_LIMITS.webchatMessageVisitorDay],
    [key('message-widget', widgetId, 'widget'), RATE_LIMITS.webchatMessageWidget],
  ]);
}

/** GET messages: 60/min per visitor and 600/min per IP, per process. */
export function limitPoll(request: Request, widgetId: string, tokenHash: string): RateLimitResult | null {
  return firstLocal([
    [key('poll-visitor', widgetId, tokenHash), RATE_LIMITS.webchatPollVisitor],
    [key('poll-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatPollIp],
  ]);
}

/** POST read: 60/min per visitor, per process. */
export function limitRead(widgetId: string, tokenHash: string): RateLimitResult | null {
  return firstLocal([[key('read', widgetId, tokenHash), RATE_LIMITS.webchatPollVisitor]]);
}

/** v1.2-w3 GET media: 240/min per IP, per process. */
export function limitMedia(request: Request, widgetId: string): RateLimitResult | null {
  return firstLocal([[key('media-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatMediaIp]]);
}

/** v1.2-w3 POST uploads, in the route before the body is read: 10/min per IP. */
export function limitUploadIp(request: Request, widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([[key('upload-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatUploadIp]]);
}

/**
 * v1.2-w3 POST uploads, only once the token matched a visitor: 5/min and 20/day per visitor,
 * 50/hour and 100/day per widget.
 */
export function limitUploadVisitor(widgetId: string, tokenHash: string): Promise<RateLimitResult | null> {
  return firstShared([
    [key('upload-visitor', widgetId, tokenHash), RATE_LIMITS.webchatUploadVisitor],
    [key('upload-visitor-day', widgetId, tokenHash), RATE_LIMITS.webchatUploadVisitorDay],
    [key('upload-widget', widgetId, 'widget'), RATE_LIMITS.webchatUploadWidget],
    [key('upload-widget-day', widgetId, 'widget'), RATE_LIMITS.webchatUploadWidgetDay],
  ]);
}

/** v1.2-w5 POST details, in the route before any transaction: 20/min per IP. */
export function limitDetailsIp(request: Request, widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([[key('details-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatDetailsIp]]);
}

/** v1.2-w5 POST details, only once the token matched a visitor: 10/hour per visitor, 600/hour per widget. */
export function limitDetailsVisitor(widgetId: string, tokenHash: string): Promise<RateLimitResult | null> {
  return firstShared([
    [key('details-visitor', widgetId, tokenHash), RATE_LIMITS.webchatDetailsVisitor],
    [key('details-widget', widgetId, 'widget'), RATE_LIMITS.webchatDetailsWidget],
  ]);
}

/** v2.2-f GET popups: 120/min per IP, per process. */
export function limitPopups(request: Request, widgetId: string): RateLimitResult | null {
  return firstLocal([[key('popups', widgetId, requestIpKey(request)), RATE_LIMITS.webchatPopupsIp]]);
}

/** v2.2-f POST popup code, in the route before any transaction: 10/min and 40/day per IP. */
export function limitPopupCodeIp(request: Request, widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([
    [key('popup-code-ip', widgetId, requestIpKey(request)), RATE_LIMITS.webchatPopupCodeIp],
    [key('popup-code-ip-day', widgetId, requestIpKey(request)), RATE_LIMITS.webchatPopupCodeIpDay],
  ]);
}

/** v2.2-f POST popup code, only once the pop-up was found: 2,000/hour per widget. */
export function limitPopupCodeWidget(widgetId: string): Promise<RateLimitResult | null> {
  return firstShared([[key('popup-code-widget', widgetId, 'widget'), RATE_LIMITS.webchatPopupCodeWidget]]);
}

/**
 * v1.5-i: an AI reply in a website chat, checked in the AI job before any credit or model call: 20/hour
 * per visitor chat, 60/min per widget, and the widget's own daily cap per 24-hour fixed window.
 */
export function limitWebchatAi(widgetId: string, conversationId: string, dailyCap: number): Promise<RateLimitResult | null> {
  return firstShared([
    [key('ai-visitor', widgetId, conversationId), RATE_LIMITS.webchatAiVisitor],
    [key('ai-widget', widgetId, 'widget'), RATE_LIMITS.webchatAiWidget],
    [key('ai-day', widgetId, 'widget'), { limit: dailyCap, windowMs: 86_400_000 }],
  ]);
}

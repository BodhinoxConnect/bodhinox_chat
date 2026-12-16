// V1.2 website chat (v1.2-w4): who may frame /widget/frame/<key>. src/proxy.ts calls frameGuard for
// every /widget/frame/* request: with WEBCHAT_ENABLED off, a malformed key, an unknown, disabled or
// deleted widget, a plan without web_chat, a suspended workspace or a gate error, the page keeps
// X-Frame-Options: DENY and an enforced frame-ancestors 'none'. Otherwise the response may be framed
// only by the widget's allowed domains (and the app itself, for the Settings preview) through an
// enforced frame-ancestors. Every other route keeps DENY (next.config.ts). Nothing here logs.
import { parseAllowedDomain, webchatEnabled } from './config';
import { limitBurst } from './limits';
import { isWidgetKey, widgetGate } from './public-config';
import type { RateLimitResult } from '@/lib/rate-limit';

export const DENY = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" } as const;

/**
 * The enforced frame-ancestors directive for a widget: 'self' plus https:// and http:// for each
 * allowed domain, default ports only (corsOrigin accepts the same origins). Each domain is parsed again, so nothing but a
 * plain host name or a leading `*.` wildcard can reach the header. An empty list: 'self' only.
 */
export function frameAncestors(allowedDomains: readonly string[]): string {
  const sources: string[] = ["'self'"];
  for (const item of allowedDomains) {
    const domain = typeof item === 'string' ? parseAllowedDomain(item) : null;
    if (!domain) continue;
    for (const scheme of ['https://', 'http://']) {
      const source = `${scheme}${domain}`;
      if (!sources.includes(source)) sources.push(source);
    }
  }
  return `frame-ancestors ${sources.join(' ')}`;
}

export type FrameGuard = { kind: 'deny' } | { kind: 'limited'; result: RateLimitResult } | { kind: 'allow'; csp: string };

const FRAME_PREFIX = '/widget/frame/';

/** The framing decision: only a path that is exactly /widget/frame/<key>, in lower case, can be allowed. */
export async function frameGuard(request: Request, pathname: string): Promise<FrameGuard> {
  if (!webchatEnabled()) return { kind: 'deny' };
  const key = pathname.startsWith(FRAME_PREFIX) ? pathname.slice(FRAME_PREFIX.length) : null;
  if (!isWidgetKey(key)) return { kind: 'deny' };
  const limited = limitBurst(request);
  if (limited) return { kind: 'limited', result: limited };
  try {
    const gate = await widgetGate(key);
    return gate ? { kind: 'allow', csp: frameAncestors(gate.allowedDomains) } : { kind: 'deny' };
  } catch {
    return { kind: 'deny' };
  }
}

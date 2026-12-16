// V1.2 website chat (v1.2-w8): device and browser family of a visit, from the user-agent. Pure. Only
// these two fixed words are stored (web_chat_sessions.device / browser), never the user-agent itself.
// An iPad in its default desktop mode says it is a Mac, so it counts as desktop.

export const WEBCHAT_DEVICES = ['desktop', 'mobile', 'tablet'] as const;
export const WEBCHAT_BROWSERS = ['chrome', 'safari', 'firefox', 'edge', 'opera', 'samsung', 'other'] as const;
export type WebchatDevice = (typeof WEBCHAT_DEVICES)[number];
export type WebchatBrowser = (typeof WEBCHAT_BROWSERS)[number];

const UA_MAX = 512;

/** First match wins: Edge, Opera and Samsung Internet also name Chrome, and Chrome also names Safari. */
const BROWSERS: [WebchatBrowser, RegExp][] = [
  ['edge', /\bedg(e|a|ios)?\//],
  ['opera', /\bopr\/|\bopios\/|\bopt\/|opera/],
  ['samsung', /samsungbrowser/],
  ['firefox', /firefox|fxios/],
  ['chrome', /chrome|crios/],
  ['safari', /version\/.*safari/],
];

export function classifyUserAgent(userAgent: string | null): { device: WebchatDevice | null; browser: WebchatBrowser | null } {
  const ua = (userAgent ?? '').slice(0, UA_MAX).trim().toLowerCase();
  if (!ua) return { device: null, browser: null };
  const device = /ipad|tablet|playbook|silk/.test(ua) || (ua.includes('android') && !ua.includes('mobile')) ? 'tablet'
    : /mobi|iphone|ipod|windows phone/.test(ua) ? 'mobile' : 'desktop';
  return { device, browser: BROWSERS.find(([, pattern]) => pattern.test(ua))?.[0] ?? 'other' };
}

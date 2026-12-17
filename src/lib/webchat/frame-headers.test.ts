// v1.2-w4: only the widget's allowed domains may frame /widget/frame/<key>; everything else is DENY.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ gate: vi.fn(), burst: vi.fn() }));
vi.mock('./public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => h.gate(...a) }));
vi.mock('./limits', () => ({ limitBurst: (...a: unknown[]) => h.burst(...a) }));

import { DENY, frameAncestors, frameGuard } from './frame-headers';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const request = () => new Request(`https://app.test/widget/frame/${KEY}`);

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue({ accountId: 'a', widgetId: 'w', allowedDomains: ['shop.example.com', '*.example.org'], away: false });
  h.burst.mockReset().mockReturnValue(null);
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('frameAncestors', () => {
  it("is 'self' only for an empty list", () => {
    expect(frameAncestors([])).toBe("frame-ancestors 'self'");
  });

  it('gives https and http sources for an exact domain and a wildcard', () => {
    expect(frameAncestors(['shop.example.com'])).toBe("frame-ancestors 'self' https://shop.example.com http://shop.example.com");
    expect(frameAncestors(['*.example.com'])).toBe("frame-ancestors 'self' https://*.example.com http://*.example.com");
  });

  it.each(['shop .example.com', 'shop.example.com;script-src *', "shop.example.com'", 'shop.example.com\nX: y', 'https://x.com', 'localhost', ''])(
    'drops %j (no header injection)', (bad) => {
      expect(frameAncestors([bad, 'ok.example.com'])).toBe("frame-ancestors 'self' https://ok.example.com http://ok.example.com");
    });
});

describe('frameGuard', () => {
  it('denies without a gate call while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(await frameGuard(request(), `/widget/frame/${KEY}`)).toEqual({ kind: 'deny' });
    expect(h.gate).not.toHaveBeenCalled();
    expect(h.burst).not.toHaveBeenCalled();
  });

  it('denies a malformed key without a gate call', async () => {
    expect(await frameGuard(request(), '/widget/frame/wk_bad')).toEqual({ kind: 'deny' });
    expect(await frameGuard(request(), '/widget/frame/')).toEqual({ kind: 'deny' });
    expect(await frameGuard(request(), `/widget/frame/${KEY}/x`)).toEqual({ kind: 'deny' });
    expect(await frameGuard(request(), `/WIDGET/frame/${KEY}`)).toEqual({ kind: 'deny' });
    expect(h.gate).not.toHaveBeenCalled();
  });

  it('denies an unknown widget and a gate that throws', async () => {
    h.gate.mockResolvedValueOnce(null);
    expect(await frameGuard(request(), `/widget/frame/${KEY}`)).toEqual({ kind: 'deny' });
    h.gate.mockRejectedValueOnce(new Error('db down'));
    expect(await frameGuard(request(), `/widget/frame/${KEY}`)).toEqual({ kind: 'deny' });
  });

  it('is limited when the per-IP burst is used up, before the gate', async () => {
    const result = { success: false, limit: 1, remaining: 0, reset: Date.now() + 1000 };
    h.burst.mockReturnValue(result);
    expect(await frameGuard(request(), `/widget/frame/${KEY}`)).toEqual({ kind: 'limited', result });
    expect(h.gate).not.toHaveBeenCalled();
  });

  it('allows with a CSP naming exactly the widget domains', async () => {
    expect(await frameGuard(request(), `/widget/frame/${KEY}`)).toEqual({ kind: 'allow',
      csp: "frame-ancestors 'self' https://shop.example.com http://shop.example.com https://*.example.org http://*.example.org" });
    expect(h.gate).toHaveBeenCalledWith(KEY);
  });

  it('DENY is the X-Frame-Options plus enforced frame-ancestors none pair', () => {
    expect(DENY).toEqual({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
  });
});

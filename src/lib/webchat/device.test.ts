import { describe, expect, it } from 'vitest';
import { classifyUserAgent, WEBCHAT_BROWSERS, WEBCHAT_DEVICES } from './device';

const KIT = 'AppleWebKit/537.36 (KHTML, like Gecko)';
const IOS = 'AppleWebKit/605.1.15 (KHTML, like Gecko)';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

describe('user-agent classifier', () => {
  it.each([
    ['iPhone Safari', `${IPHONE} ${IOS} Version/18.1 Mobile/15E148 Safari/604.1`, 'mobile', 'safari'],
    ['iPhone Chrome', `${IPHONE} ${IOS} CriOS/131.0 Mobile/15E148 Safari/604.1`, 'mobile', 'chrome'],
    ['iPhone Edge', `${IPHONE} ${IOS} Version/18.0 EdgiOS/131.0 Mobile/15E148 Safari/604.1`, 'mobile', 'edge'],
    ['iPhone Firefox', `${IPHONE} ${IOS} FxiOS/133.0 Mobile/15E148 Safari/605.1.15`, 'mobile', 'firefox'],
    ['Android Chrome phone', `Mozilla/5.0 (Linux; Android 10; K) ${KIT} Chrome/131.0.0.0 Mobile Safari/537.36`, 'mobile', 'chrome'],
    ['Android Edge phone', `Mozilla/5.0 (Linux; Android 10; K) ${KIT} Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0`, 'mobile', 'edge'],
    ['Android tablet', `Mozilla/5.0 (Linux; Android 13; SM-X200) ${KIT} Chrome/131.0.0.0 Safari/537.36`, 'tablet', 'chrome'],
    ['Samsung Internet', `Mozilla/5.0 (Linux; Android 14; SM-S921B) ${KIT} SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36`, 'mobile', 'samsung'],
    ['iPad', `Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) ${IOS} Version/12.1 Mobile/15E148 Safari/604.1`, 'tablet', 'safari'],
    ['Windows Edge', `${WIN} ${KIT} Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0`, 'desktop', 'edge'],
    ['Windows Opera', `${WIN} ${KIT} Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0`, 'desktop', 'opera'],
    ['Windows Chrome', `${WIN} ${KIT} Chrome/131.0.0.0 Safari/537.36`, 'desktop', 'chrome'],
    ['macOS Safari', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${IOS} Version/18.1 Safari/605.1.15`, 'desktop', 'safari'],
    ['Linux Firefox', 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'desktop', 'firefox'],
    ['a bot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'desktop', 'other'],
  ])('%s', (_name, ua, device, browser) => {
    expect(classifyUserAgent(ua)).toEqual({ device, browser });
  });

  it('knows nothing without a user-agent', () => {
    for (const ua of [null, '', '   ']) expect(classifyUserAgent(ua)).toEqual({ device: null, browser: null });
  });

  it('reads only the first 512 characters and always answers one of the fixed words', () => {
    const got = classifyUserAgent(`${'x"\';<>'.repeat(1700)} iPhone Firefox/1`);
    expect(got).toEqual({ device: 'desktop', browser: 'other' });
    expect(WEBCHAT_DEVICES).toContain(got.device);
    expect(Math.max(...WEBCHAT_BROWSERS.map((b) => b.length))).toBeLessThanOrEqual(40);
  });
});

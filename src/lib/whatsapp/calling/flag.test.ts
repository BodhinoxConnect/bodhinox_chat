import { afterEach, describe, expect, it, vi } from 'vitest';
import { callingEnabled, callingPublicEnabled } from './flag';

describe('calling switch', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is on only for exactly "true"', () => {
    expect(callingEnabled({})).toBe(false);
    for (const value of ['', '1', 'TRUE', 'yes', ' true']) expect(callingEnabled({ WHATSAPP_CALLING_ENABLED: value })).toBe(false);
    expect(callingEnabled({ WHATSAPP_CALLING_ENABLED: 'true' })).toBe(true);
  });

  it('reads the browser mirror separately', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    expect(callingPublicEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(callingPublicEnabled()).toBe(true);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { callingEnabled, callingOutboundEnabled, callingOutboundPublicEnabled, callingPublicEnabled } from './flag';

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

describe('outbound calling switch', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('needs the base switch and its own, each exactly "true"', () => {
    const base = { WHATSAPP_CALLING_ENABLED: 'true' };
    expect(callingOutboundEnabled({})).toBe(false);
    expect(callingOutboundEnabled(base)).toBe(false);
    expect(callingOutboundEnabled({ WHATSAPP_CALLING_OUTBOUND_ENABLED: 'true' })).toBe(false);
    expect(callingOutboundEnabled({ ...base, WHATSAPP_CALLING_OUTBOUND_ENABLED: '1' })).toBe(false);
    expect(callingOutboundEnabled({ ...base, WHATSAPP_CALLING_OUTBOUND_ENABLED: 'true' })).toBe(true);
  });

  it('the browser mirror needs both build variables', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
    expect(callingOutboundPublicEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(callingOutboundPublicEnabled()).toBe(true);
  });
});

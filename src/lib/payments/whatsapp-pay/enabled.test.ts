import { afterEach, expect, it, vi } from 'vitest';
import { whatsappPayEnabled, whatsappPayUiEnabled } from './enabled';

afterEach(() => vi.unstubAllEnvs());

it('turns on only for exactly "true" after trimming', () => {
  expect(whatsappPayEnabled({})).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: '' })).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: 'false' })).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: '1' })).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: 'TRUE' })).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: 'on' })).toBe(false);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: 'true' })).toBe(true);
  expect(whatsappPayEnabled({ WHATSAPP_PAY_ENABLED: ' true ' })).toBe(true);
});

it('reads the server variable from the environment by default', () => {
  vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
  expect(whatsappPayEnabled()).toBe(true);
  vi.stubEnv('WHATSAPP_PAY_ENABLED', 'false');
  expect(whatsappPayEnabled()).toBe(false);
});

it('the UI flag reads only NEXT_PUBLIC_WHATSAPP_PAY_ENABLED', () => {
  vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_PAY_ENABLED', '');
  expect(whatsappPayUiEnabled()).toBe(false);
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_PAY_ENABLED', 'true');
  expect(whatsappPayUiEnabled()).toBe(true);
});

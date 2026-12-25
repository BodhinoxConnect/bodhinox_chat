import { afterEach, expect, it, vi } from 'vitest';
import { loginDeviceAlertsEnabled, loginDeviceAlertsUiEnabled } from './device-alerts-config';

afterEach(() => vi.unstubAllEnvs());

it('is on for exactly "true", and the browser mirror is separate', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'true ']) expect(loginDeviceAlertsEnabled({ LOGIN_DEVICE_ALERTS_ENABLED: value })).toBe(false);
  expect(loginDeviceAlertsEnabled({ LOGIN_DEVICE_ALERTS_ENABLED: 'true' })).toBe(true);
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  expect(loginDeviceAlertsUiEnabled()).toBe(false);
  vi.stubEnv('NEXT_PUBLIC_LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  expect(loginDeviceAlertsUiEnabled()).toBe(true);
});

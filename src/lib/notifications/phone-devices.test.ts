import { expect, it } from 'vitest';
import { parsePhone, phonePushEnabled } from './phone-devices';

const token = 'made-up-token';

it('is on only for exactly "true"', () => {
  expect(phonePushEnabled({ PHONE_PUSH_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', 'yes']) expect(phonePushEnabled({ PHONE_PUSH_ENABLED: value })).toBe(false);
});

it('reads what the phone app sends', () => {
  expect(parsePhone({ platform: 'android', token, deviceName: 'Test phone', appVersion: '1.0.0' }))
    .toEqual({ platform: 'android', token, deviceName: 'Test phone', appVersion: '1.0.0' });
  expect(parsePhone({ platform: 'ios', token })).toEqual({ platform: 'ios', token, deviceName: null, appVersion: null });
});

it('makes the name one short line', () => {
  const name = (deviceName: string) => parsePhone({ platform: 'ios', token, deviceName })?.deviceName;
  expect(name('  My\u0000 \nphone\u202e ')).toBe('My   phone');
  expect(name(' \n ')).toBeNull();
  expect(name('\u{1f4f1}'.repeat(100))).toBe('\u{1f4f1}'.repeat(80));
});

it.each([
  null, [], 'text', {}, { platform: 'web', token }, { platform: 'android' }, { platform: 'android', token: 7 },
  { platform: 'android', token: 'short' }, { platform: 'android', token: 'has a space in it' }, { platform: 'android', token: 'x'.repeat(4097) },
  { platform: 'android', token, deviceName: 5 },
])('refuses %j', (body) => {
  expect(parsePhone(body)).toBeNull();
});

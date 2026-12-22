import { expect, it } from 'vitest';
import { contactTimeZone } from './zone';

it('knows the zone of a country that has one', () => {
  expect(contactTimeZone('+919812345678')).toBe('Asia/Kolkata');
  expect(contactTimeZone('971501234567')).toBe('Asia/Dubai');
  expect(contactTimeZone('+44 7700 900123')).toBe('Europe/London');
});

it.each(['+14155550123', '+79161234567', '+5511912345678', 'US.13491208655302741918', 'junk', '', null, undefined])('has none for %j', (phone) => {
  expect(contactTimeZone(phone)).toBeNull();
});

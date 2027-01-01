import { describe, expect, it } from 'vitest';

import { bodyOf, emptyForm, fromLocalInput, toLocalInput, validate } from './product-form-state';

// Publish and hide times are typed in the workspace time zone and saved as UTC instants.
const form = (publishAt: string, hideAt: string) => ({ ...emptyForm(), name: 'Tulsi', publishAt, hideAt });

it('sends the two page texts trimmed, empty as none (backlog 304)', () => {
  expect(bodyOf({ ...emptyForm(), name: 'Tulsi', highlights: ' One\nTwo ', buyButton: ' ' }, 'INR', null, null, 'Asia/Kolkata')).toMatchObject({ highlights: 'One\nTwo', buy_button_text: null });
});

describe('product publish and hide times in the workspace zone', () => {
  it('saves a typed time as the workspace instant, across the India day boundary', () => {
    const body = bodyOf(form('2026-12-01T01:30', ''), 'INR', null, null, 'Asia/Kolkata');
    expect(body.publish_at).toBe('2026-11-30T20:00:00.000Z');
    expect(body.hide_at).toBeNull();
    expect(toLocalInput('2026-11-30T20:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-01T01:30');
  });

  it('follows New York across daylight saving', () => {
    expect(fromLocalInput('2026-03-07T09:00', 'America/New_York')).toBe('2026-03-07T14:00:00.000Z');
    expect(fromLocalInput('2026-03-09T09:00', 'America/New_York')).toBe('2026-03-09T13:00:00.000Z');
  });

  it('flags a hide time before the publish time, and a time that does not exist in the zone', () => {
    expect(validate(form('2026-12-02T10:00', '2026-12-01T10:00'), 'INR', 'Asia/Kolkata').schedule).toBe(true);
    expect(validate(form('2026-12-01T10:00', '2026-12-02T10:00'), 'INR', 'Asia/Kolkata').schedule).toBe(false);
    expect(validate(form('2026-03-08T02:30', ''), 'USD', 'America/New_York').schedule).toBe(true);
    expect(validate(form('', ''), 'INR', 'Asia/Kolkata').schedule).toBe(false);
  });
});

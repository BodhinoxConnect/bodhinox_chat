import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contactInitials, contactLabel, formatDay, formatLastSeen, formatWhen } from './format';

const t = (key: string, values?: Record<string, string | number>) =>
  key === 'dates.at' ? `${values?.day}, ${values?.time}` : key === 'dates.today' ? 'Today' : key === 'dates.yesterday' ? 'Yesterday' : key;

const IST = 'Asia/Kolkata';

describe('contact date words', () => {
  // 13 Nov 2026, 15:00 in India.
  const now = new Date('2026-11-13T09:30:00Z');

  it('says today, yesterday, a weekday within the week, then a date', () => {
    expect(formatLastSeen('2026-11-13T03:30:00Z', 'en', IST, t, now)).toBe('Today');
    expect(formatLastSeen('2026-11-12T17:30:00Z', 'en', IST, t, now)).toBe('Yesterday');
    expect(formatLastSeen('2026-11-10T03:30:00Z', 'en', IST, t, now)).toBe('Tue');
    expect(formatLastSeen('2026-10-02T03:30:00Z', 'en', IST, t, now)).toBe('Oct 2');
    expect(formatLastSeen('2025-10-02T03:30:00Z', 'en', IST, t, now)).toBe('Oct 2, 2025');
    expect(formatLastSeen('not a date', 'en', IST, t, now)).toBe('');
  });

  it('counts days in the workspace zone, not the browser one', () => {
    // 20:00 UTC on 12 Nov is already 13 Nov in India, but still 12 Nov in New York.
    expect(formatLastSeen('2026-11-12T20:00:00Z', 'en', IST, t, now)).toBe('Today');
    expect(formatLastSeen('2026-11-12T20:00:00Z', 'en', 'America/New_York', t, now)).toBe('Yesterday');
  });

  it('adds the time for the timeline and shows a full day for Added', () => {
    expect(formatWhen('2026-11-13T09:15:00Z', 'en', IST, t, now)).toBe('Today, 2:45 PM');
    expect(formatWhen('2026-11-13T09:15:00Z', 'en', 'UTC', t, now)).toBe('Today, 9:15 AM');
    expect(formatDay('2026-10-12T06:30:00Z', 'en', IST)).toBe('Oct 12, 2026');
  });
});

describe('a contact row', () => {
  it('drops hidden direction characters from the label and the initials', () => {
    expect(contactLabel({ name: 'Asha\u202Egpj.exe', phone: '+91' })).toBe('Ashagpj.exe');
    expect(contactInitials({ name: '\u202EAsha Rao' })).toBe(contactInitials({ name: 'Asha Rao' }));
    expect(contactInitials({ name: 'Asha Rao' })).toBe('AR');
  });
  it('falls back when the name holds nothing visible', () => {
    expect(contactLabel({ name: ' \u200F ', phone: '+919000000001' })).toBe('+919000000001');
    expect(contactLabel({ name: null, phone: null, instagram_username: 'asha' })).toBe('asha');
  });
  it('is what the People page uses for its rows', () => {
    const page = readFileSync('src/app/(dashboard)/contacts/page.tsx', 'utf8');
    expect(page.match(/const label = contactLabel\(contact\);/g)).toHaveLength(2);
    expect(page.match(/\{contactInitials\(contact\)\}/g)).toHaveLength(2);
    expect(page).not.toMatch(/initials\(contact\.name\)/);
  });
});

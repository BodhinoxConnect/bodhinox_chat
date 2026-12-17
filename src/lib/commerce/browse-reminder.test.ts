// v1.4-b browse reminders without a database: the switch, the keys, who may get one, the 7-day cap and what an admin may save.
import { describe, expect, it } from 'vitest';

import { browseConsentRefusal, browseDay, browseIntentKey, browseJobKey, browseSubjectKey, inBrowseCooldown } from './browse-reminder';
import { browseReminderEnabled, shouldReportBrowse } from './browse-reminder-config';
import { parseBrowseSettings } from './marketing-settings';
import { CUSTOMER_COOKIE } from './shop-customer-cookie';

const CONTACT = '11111111-1111-4111-8111-111111111111';

describe('browse reminders', () => {
  it('are on only for exactly "true"', () => {
    expect(browseReminderEnabled({ BROWSE_REMINDER_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', 'True', '1', 'yes', ' true']) expect(browseReminderEnabled({ BROWSE_REMINDER_ENABLED: value })).toBe(false);
  });

  it('are reported by shop pages only with the switch on and an account cookie', () => {
    const cookie = `${CUSTOMER_COOKIE}=${'a'.repeat(43)}`, on = { BROWSE_REMINDER_ENABLED: 'true' };
    expect(shouldReportBrowse(cookie, on)).toBe(true);
    for (const value of [undefined, '', 'TRUE']) expect(shouldReportBrowse(cookie, { BROWSE_REMINDER_ENABLED: value })).toBe(false);
    for (const header of [null, '', 'theme=dark', `${CUSTOMER_COOKIE}=short`]) expect(shouldReportBrowse(header, on)).toBe(false);
  });

  it('use one key per contact and UTC day', () => {
    expect(browseDay(new Date('2027-02-21T23:59:59Z'))).toBe('20270221');
    const key = browseSubjectKey(CONTACT, '20270221');
    expect([key, browseJobKey(key), browseIntentKey(key)]).toEqual([`${CONTACT}:20270221`, `browse:${CONTACT}:20270221`, `browse_reminder:${CONTACT}:20270221`]);
  });

  it('need an explicit marketing opt-in, and a block or an opt-out always wins', () => {
    const at = new Date(), contact = { blocked_at: null, opted_out_at: null, opted_in_at: null };
    expect(browseConsentRefusal(contact, false)).toBe('no_marketing_consent');
    expect(browseConsentRefusal(contact, true)).toBeNull();
    expect(browseConsentRefusal({ ...contact, opted_in_at: at }, false)).toBeNull();
    expect(browseConsentRefusal({ ...contact, opted_in_at: at, opted_out_at: at }, true)).toBe('opted_out');
    expect(browseConsentRefusal({ ...contact, opted_in_at: at, blocked_at: at }, true)).toBe('contact_blocked');
  });

  it('wait 7 full days', () => {
    const now = new Date('2027-02-21T10:00:00Z'), ago = (ms: number) => new Date(now.getTime() - ms), week = 7 * 86_400_000;
    expect(inBrowseCooldown(null, now)).toBe(false);
    expect(inBrowseCooldown(ago(week - 1), now)).toBe(true);
    expect(inBrowseCooldown(ago(week), now)).toBe(false);
  });

  it('accept only valid settings and name the bad field', () => {
    const template = { name: ' browse ', language: 'en' };
    expect(parseBrowseSettings({ enabled: true, delay_minutes: 30, template })).toEqual({ enabled: true, delay_minutes: 30, template: { name: 'browse', language: 'en' } });
    expect(parseBrowseSettings({ enabled: false, delay_minutes: 1440, template: null })).toEqual({ enabled: false, delay_minutes: 1440, template: null });
    for (const [body, field] of [
      [null, 'enabled'], [{ enabled: 'true', delay_minutes: 60, template }, 'enabled'],
      [{ enabled: true, delay_minutes: 29, template }, 'delay_minutes'], [{ enabled: true, delay_minutes: 1441, template }, 'delay_minutes'],
      [{ enabled: true, delay_minutes: 60 }, 'template'], [{ enabled: true, delay_minutes: 60, template: { name: 'x' } }, 'template.language'],
      [{ enabled: true, delay_minutes: 60, template: { language: 'en' } }, 'template.name'],
    ] as const) expect(() => parseBrowseSettings(body)).toThrow(expect.objectContaining({ code: 'invalid', detail: { field } }));
  });
});

// Stage 5: the Working hours card saves only its own fields, so it never
// reverts the pause, assignment or visibility settings another card changed
// after this one loaded; and, as a client component, it reads the Stage 5
// defaults from @/types rather than the server-side settings module.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import en from '../../../../messages/en.json';
import { AwayModeRows, closeTimeBody, closeTimeMinutes, closeTimeOf, workingHoursBody } from './working-hours-card';

describe('WorkingHoursCard save body', () => {
  it('leaves the Stage 5 settings out, keeping every working-hours field', () => {
    const settings = {
      ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: true, away_reply_mode: 'note' as const, auto_contact_owner: false,
      agent_reply_pause_minutes: 60, auto_assign_mode: 'basic' as const, agent_visibility: 'assigned_or_team' as const,
      handoff_reminder_minutes: 30, send_read_receipts: true, keep_customer_deleted_messages: true, auto_assign_method: 'fewest_open' as const,
      resolve_handback_enabled: false, resolve_summary_enabled: true,
      close_reason_mode: 'off' as const, instagram_quiet_messages: [],
    };
    const body = workingHoursBody(settings);
    for (const key of ['agent_reply_pause_minutes', 'auto_assign_mode', 'agent_visibility', 'handoff_reminder_minutes', 'send_read_receipts', 'keep_customer_deleted_messages', 'auto_assign_method', 'close_reason_mode', 'instagram_quiet_messages']) expect(body).not.toHaveProperty(key);
    expect(body).toMatchObject({ timezone: settings.timezone, instagram_away_message_enabled: true, away_reply_mode: 'note', working_hours: {} });
    // The input is not mutated (it is the card's state).
    expect(settings.auto_assign_mode).toBe('basic');
  });

  it('imports nothing but types from the server-side settings module', () => {
    const source = readFileSync(path.join(__dirname, 'working-hours-card.tsx'), 'utf8');
    const imports = source.match(/^import[^;]*from ["']@\/lib\/inbox\/inbox-settings["'];?$/gm) ?? [];
    for (const line of imports) expect(line, line).toMatch(/^import type /);
  });
});

describe('the closing time (A04, 203)', () => {
  const stored = (minutes: number | null, hours: number | null) => ({ auto_resolve_after_minutes: minutes, auto_resolve_after_hours: hours }) as Parameters<typeof closeTimeBody>[0];

  it('shows the largest unit that fits, and the hours while no minutes are stored', () => {
    expect(closeTimeOf(stored(45, 1))).toEqual({ count: '45', unit: 'minutes' });
    expect(closeTimeOf(stored(120, 2))).toEqual({ count: '2', unit: 'hours' });
    expect(closeTimeOf(stored(null, 48))).toEqual({ count: '2', unit: 'days' });
    expect(closeTimeOf(stored(null, null))).toEqual({ count: '', unit: 'hours' });
  });

  it('takes 10 minutes to 30 days, nothing for off', () => {
    expect(closeTimeMinutes({ count: '10', unit: 'minutes' })).toBe(10);
    expect(closeTimeMinutes({ count: '30', unit: 'days' })).toBe(43_200);
    expect(closeTimeMinutes({ count: ' ', unit: 'days' })).toBeNull();
    for (const time of [{ count: '9', unit: 'minutes' }, { count: '31', unit: 'days' }, { count: '0', unit: 'hours' }, { count: '10.5', unit: 'minutes' }] as const)
      expect(closeTimeMinutes(time), time.count).toBeUndefined();
  });

  it('sends both fields, both empty for off, and an unchanged time as it is stored', () => {
    expect(closeTimeBody(stored(null, null), { count: '90', unit: 'minutes' })).toEqual(stored(90, 2));
    expect(closeTimeBody(stored(90, 2), { count: '', unit: 'minutes' })).toEqual(stored(null, null));
    expect(closeTimeBody(stored(null, 24), { count: '1', unit: 'days' })).toEqual(stored(null, 24));
  });
});

it('says that the away message goes to Messenger chats too only where it does (v2.3-g)', () => {
  const T = en.Settings.workingHours;
  const rows = (messenger?: boolean) => renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages: en } as never,
    createElement(AwayModeRows, { value: 'customer', disabled: false, messenger, onChange: () => {} })));
  expect(rows()).toContain(`${T.awayModeHint}</p>`);
  expect(rows(true)).toContain(`${T.awayModeHint} ${T.awayMessenger}</p>`);
});

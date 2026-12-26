// Stage 5: the Working hours card saves only its own fields, so it never
// reverts the pause, assignment or visibility settings another card changed
// after this one loaded; and, as a client component, it reads the Stage 5
// defaults from @/types rather than the server-side settings module.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { closeTimeBody, closeTimeMinutes, closeTimeOf, workingHoursBody } from './working-hours-card';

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
    expect(closeTimeOf(stored(45, 1))).toEqual({ amount: '45', unit: 'minutes' });
    expect(closeTimeOf(stored(120, 2))).toEqual({ amount: '2', unit: 'hours' });
    expect(closeTimeOf(stored(null, 48))).toEqual({ amount: '2', unit: 'days' });
    expect(closeTimeOf(stored(null, null))).toEqual({ amount: '', unit: 'hours' });
  });

  it('takes 10 minutes to 30 days, nothing for off', () => {
    expect(closeTimeMinutes({ amount: '10', unit: 'minutes' })).toBe(10);
    expect(closeTimeMinutes({ amount: '30', unit: 'days' })).toBe(43_200);
    expect(closeTimeMinutes({ amount: ' ', unit: 'days' })).toBeNull();
    for (const time of [{ amount: '9', unit: 'minutes' }, { amount: '31', unit: 'days' }, { amount: '0', unit: 'hours' }, { amount: '10.5', unit: 'minutes' }] as const)
      expect(closeTimeMinutes(time), time.amount).toBeUndefined();
  });

  it('sends both fields, both empty for off, and an unchanged time as it is stored', () => {
    expect(closeTimeBody(stored(null, null), { amount: '90', unit: 'minutes' })).toEqual(stored(90, 2));
    expect(closeTimeBody(stored(90, 2), { amount: '', unit: 'minutes' })).toEqual(stored(null, null));
    expect(closeTimeBody(stored(null, 24), { amount: '1', unit: 'days' })).toEqual(stored(null, 24));
  });
});

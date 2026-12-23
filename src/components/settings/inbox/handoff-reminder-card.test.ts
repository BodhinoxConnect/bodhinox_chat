// v1.1-d: the handoff reminder card saves only its own setting, so it never
// reverts the pause, assignment or visibility settings another card changed
// after this one loaded; and, as a client component, it imports nothing but
// types from the server-side settings module.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { HANDOFF_REMINDER_CHOICES, handoffReminderBody } from './handoff-reminder-card';

describe('HandoffReminderCard save body', () => {
  it('keeps the stored non-behaviour settings, omits the other behaviour keys and sets this one', () => {
    const stored = {
      ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: true, away_reply_mode: 'note' as const, auto_contact_owner: false,
      agent_reply_pause_minutes: 60, auto_assign_mode: 'basic' as const, agent_visibility: 'assigned_or_team' as const,
      handoff_reminder_minutes: 15, send_read_receipts: true, keep_customer_deleted_messages: true, auto_assign_method: 'fewest_open' as const,
      resolve_handback_enabled: false, resolve_summary_enabled: true,
    };
    const body = handoffReminderBody(stored, 30);
    for (const key of ['agent_reply_pause_minutes', 'auto_assign_mode', 'agent_visibility', 'send_read_receipts', 'keep_customer_deleted_messages', 'auto_assign_method']) expect(body).not.toHaveProperty(key);
    expect(body).toMatchObject({ timezone: stored.timezone, instagram_away_message_enabled: true, working_hours: {}, handoff_reminder_minutes: 30 });
    expect(handoffReminderBody(stored, 0)).toMatchObject({ handoff_reminder_minutes: 0 });
    expect(body).not.toHaveProperty('away_reply_mode');
    // The input is not mutated (it is the card's state).
    expect(stored.handoff_reminder_minutes).toBe(15);
  });

  it('offers Off and stays inside the database limits', () => {
    expect(HANDOFF_REMINDER_CHOICES[0]).toBe(0);
    for (const value of HANDOFF_REMINDER_CHOICES) expect(value >= 0 && value <= 1440).toBe(true);
  });

  it('imports nothing but types from the server-side settings module', () => {
    const source = readFileSync(path.join(__dirname, 'handoff-reminder-card.tsx'), 'utf8');
    const imports = source.match(/^import[^;]*from ["']@\/lib\/inbox\/inbox-settings["'];?$/gm) ?? [];
    for (const line of imports) expect(line, line).toMatch(/^import type /);
  });
});

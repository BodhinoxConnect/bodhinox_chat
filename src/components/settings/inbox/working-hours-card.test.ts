// Stage 5: the Working hours card saves only its own fields, so it never
// reverts the pause, assignment or visibility settings another card changed
// after this one loaded; and, as a client component, it reads the Stage 5
// defaults from @/types rather than the server-side settings module.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { workingHoursBody } from './working-hours-card';

describe('WorkingHoursCard save body', () => {
  it('leaves the Stage 5 settings out, keeping every working-hours field', () => {
    const settings = {
      ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: true, away_reply_mode: 'note' as const, auto_contact_owner: false,
      agent_reply_pause_minutes: 60, auto_assign_mode: 'basic' as const, agent_visibility: 'assigned_or_team' as const,
      handoff_reminder_minutes: 30, send_read_receipts: true, keep_customer_deleted_messages: true, auto_assign_method: 'fewest_open' as const,
      resolve_handback_enabled: false, resolve_summary_enabled: true,
    };
    const body = workingHoursBody(settings);
    for (const key of ['agent_reply_pause_minutes', 'auto_assign_mode', 'agent_visibility', 'handoff_reminder_minutes', 'send_read_receipts', 'keep_customer_deleted_messages', 'auto_assign_method']) expect(body).not.toHaveProperty(key);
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

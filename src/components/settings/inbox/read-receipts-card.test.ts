// v1.3-q: the card saves only its own setting, and renders nothing before the server says the switch is on.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextIntlClientProvider } from 'next-intl';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { INBOX_BEHAVIOUR_KEYS } from '@/types';
import en from '../../../../messages/en.json';
import { ReadReceiptsCard, readReceiptsBody } from './read-receipts-card';

describe('ReadReceiptsCard', () => {
  it('sends the stored settings without any inbox behaviour setting but its own', () => {
    const stored = {
      ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: true, away_reply_mode: 'note' as const, auto_contact_owner: false,
      agent_reply_pause_minutes: 60, auto_assign_mode: 'basic' as const, agent_visibility: 'assigned_or_team' as const,
      handoff_reminder_minutes: 30, send_read_receipts: false, keep_customer_deleted_messages: true, auto_assign_method: 'fewest_open' as const,
      resolve_handback_enabled: false, resolve_summary_enabled: true,
    };
    const body = readReceiptsBody(stored, true);
    expect(INBOX_BEHAVIOUR_KEYS.filter((key) => key in body)).toEqual(['send_read_receipts']);
    expect(body).toMatchObject({ timezone: stored.timezone, instagram_away_message_enabled: true, send_read_receipts: true });
    expect(readReceiptsBody({ ...stored, send_read_receipts: true }, false)).toMatchObject({ send_read_receipts: false });
    expect(body).not.toHaveProperty('away_reply_mode');
    expect(stored.send_read_receipts).toBe(false);
  });

  it('renders nothing, not even its wrapper, until the server reports the switch on', () => {
    const intl = { locale: 'en', messages: en as never, children: null } as Parameters<typeof NextIntlClientProvider>[0];
    expect(renderToStaticMarkup(createElement(NextIntlClientProvider, intl, createElement(ReadReceiptsCard, { canEdit: true })))).toBe('');
  });

  it('imports nothing but types from the server-side settings module', () => {
    const source = readFileSync(path.join(__dirname, 'read-receipts-card.tsx'), 'utf8');
    const imports = source.match(/^import[^;]*from ["']@\/lib\/inbox\/inbox-settings["'];?$/gm) ?? [];
    for (const line of imports) expect(line, line).toMatch(/^import type /);
  });
});

// v3.0-a: the card saves only the setting that changed, shows a row only for a switch that is on, and is read-only for
// anyone but admins and owners.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextIntlClientProvider } from 'next-intl';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { DEFAULT_INBOX_BEHAVIOUR, INBOX_BEHAVIOUR_KEYS } from '@/types';
import en from '../../../../messages/en.json';
import { ResolveCard, ResolveCardView, resolveBody, type ResolveCardState } from './resolve-card';

const render = (node: ReactElement) => {
  const intl = { locale: 'en', messages: en as never, children: null } as Parameters<typeof NextIntlClientProvider>[0];
  return renderToStaticMarkup(createElement(NextIntlClientProvider, intl, node));
};
const view = (state: ResolveCardState, canEdit = true) =>
  render(createElement(ResolveCardView, { state, canEdit, saving: false, onChange: () => undefined }));

describe('ResolveCard', () => {
  it('sends the stored settings without any inbox behaviour setting but the changed one', () => {
    const stored = { ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: true, away_reply_mode: 'note' as const, ...DEFAULT_INBOX_BEHAVIOUR };
    const body = resolveBody(stored, { resolve_handback_enabled: false });
    expect(INBOX_BEHAVIOUR_KEYS.filter((key) => key in body)).toEqual(['resolve_handback_enabled']);
    expect(body).toMatchObject({ timezone: stored.timezone, instagram_away_message_enabled: true, resolve_handback_enabled: false });
    expect(body).not.toHaveProperty('away_reply_mode');
    expect(stored.resolve_handback_enabled).toBe(true);
  });

  it('renders nothing before the server reports a switch on, then a row for each that is', () => {
    expect(render(createElement(ResolveCard, { canEdit: true }))).toBe('');
    expect(view({ handback: null, summary: null })).toBe('');
    const handback = view({ handback: true, summary: null });
    expect(handback).toContain('resolve-handback');
    expect(handback).not.toContain('resolve-summary');
    expect(view({ handback: null, summary: false })).toContain('resolve-summary');
  });

  it('cannot be changed by a member who is not an admin', () => {
    expect(view({ handback: true, summary: true }, false)).toMatch(/disabled/);
    expect(view({ handback: true, summary: true }, false)).toContain(en.inboxSettings.readOnly);
    expect(view({ handback: true, summary: true })).not.toContain(en.inboxSettings.readOnly);
  });

  it('imports nothing but types from the server-side settings module', () => {
    const source = readFileSync(path.join(__dirname, 'resolve-card.tsx'), 'utf8');
    for (const line of source.match(/^import[^;]*from ["']@\/lib\/inbox\/inbox-settings["'];?$/gm) ?? []) expect(line, line).toMatch(/^import type /);
  });
});

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../messages/en.json';
import { preferencesBody, preferencesDirty, PushPreviewGroup } from './notification-preferences';

const T = en.PushPreview;
const view = { available: true, enabled: false, forbidden: false, can_manage: false };
const render = (preview: typeof view, checked = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <PushPreviewGroup preview={preview} checked={checked} saving={false} policyBusy={false} onChange={() => {}} onForbid={() => {}} />
  </NextIntlClientProvider>);
/** The opening tag of the switch with this label. */
const switchTag = (html: string, label: string) => html.match(new RegExp(`<[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? '';

describe('names and messages in alerts', () => {
  it('renders nothing while previews are not available', () => {
    expect(render({ ...view, available: false, can_manage: true })).toBe('');
  });

  it('shows the workspace rule only to members who can manage it', () => {
    expect(render(view)).toContain(T.memberTitle);
    expect(render(view)).not.toContain(T.workspaceTitle);
    expect(render({ ...view, can_manage: true })).toContain(T.workspaceTitle);
  });

  it('switches the member’s own choice off and says why when the workspace forbids it', () => {
    expect(switchTag(render(view, true), T.memberTitle)).toContain('aria-checked="true"');
    const html = render({ ...view, forbidden: true }, true);
    expect(html).toContain(T.forbiddenHint);
    expect(switchTag(html, T.memberTitle)).toContain('aria-checked="false"');
    expect(switchTag(html, T.memberTitle)).toMatch(/data-disabled|disabled/);
  });

  it('is part of the draft: changing it needs a save, which sends it only while available', () => {
    const quiet = { enabled: false, start: '22:00', end: '07:00', time_zone: 'UTC', allow_mentions: true };
    const loaded = { preferences: [], quiet, preview: view, email_available: true, push_available: true, instant_alerts: false, failure_summary: false };
    const draft = { preferences: [], quiet, push_preview: false };
    expect(preferencesDirty(draft, loaded)).toBe(false);
    expect(preferencesDirty({ ...draft, push_preview: true }, loaded)).toBe(true);
    expect(preferencesBody({ ...draft, push_preview: true }, quiet, true)).toEqual({ preferences: [], quiet_hours: quiet, push_preview: true });
    expect(preferencesBody(draft, quiet, false)).toEqual({ preferences: [], quiet_hours: quiet });
  });
});

// ie-c: "Who gets the next chat" shows only while the server reports the switch on and assignment is on, and saves only its own key.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { DEFAULT_INBOX_BEHAVIOUR, INBOX_BEHAVIOUR_KEYS, type AutoAssignMode } from '@/types';
import en from '../../../../messages/en.json';
import { AssignmentMethodGroup, ContactOwnerGroup, saveBehaviour } from './assignment-mode-card';
import { pauseSettingsBody } from './automation-pause-card';

const settings = { ...DEFAULT_INBOX_SETTINGS, ...DEFAULT_INBOX_BEHAVIOUR, instagram_away_message_enabled: false, away_reply_mode: 'note' as const };
const render = (available: boolean, mode: AutoAssignMode, disabled = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ inboxSettings: en.inboxSettings }} timeZone="UTC">
    <AssignmentMethodGroup settings={{ ...settings, auto_assign_mode: mode }} available={available} disabled={disabled} onChange={() => {}} />
  </NextIntlClientProvider>);

beforeEach(() => { h.authFetch.mockReset(); });

describe('ContactOwnerGroup (v3.0-d)', () => {
  const owner = (available: boolean, on = false) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ inboxSettings: en.inboxSettings, UiKit: en.UiKit }} timeZone="UTC">
      <ContactOwnerGroup settings={{ ...settings, auto_contact_owner: on }} available={available} disabled={false} onChange={() => {}} />
    </NextIntlClientProvider>);
  it('is there only while the server reports the switch on, and shows the stored value', () => {
    expect(owner(false, true)).toBe('');
    expect(owner(true)).toContain('Make the assignee the contact&#x27;s owner');
    expect(owner(true)).toContain('aria-checked="false"');
    expect(owner(true, true)).toContain('aria-checked="true"');
  });
  it('saves a body whose only behaviour key is the owner setting', async () => {
    h.authFetch.mockResolvedValue(new Response(JSON.stringify({ settings: { ...settings, auto_contact_owner: true } })));
    expect((await saveBehaviour(settings, 'auto_contact_owner', true)).auto_contact_owner).toBe(true);
    const body = JSON.parse(h.authFetch.mock.calls[0][1].body);
    expect(INBOX_BEHAVIOUR_KEYS.filter((key) => key in body)).toEqual(['auto_contact_owner']);
  });
});

it('the automation pause card keeps the stored away reply mode too (v3.0-c)', () => {
  const body = pauseSettingsBody(settings, 60);
  expect(body).toMatchObject({ timezone: settings.timezone, agent_reply_pause_minutes: 60 });
  expect(body).not.toHaveProperty('away_reply_mode');
});

describe('AssignmentMethodGroup (ie-c)', () => {
  it('is not there while the switch or assignment is off', () => {
    expect(render(false, 'rules')).toBe('');
    expect(render(true, 'off')).toBe('');
  });
  it.each(['basic', 'rules'] as const)('offers both methods in mode %s', (mode) => {
    const html = render(true, mode);
    expect(html).toContain('Who gets the next chat');
    expect(html).toContain('In turn');
    expect(html).toContain('The agent with the fewest open chats');
  });
  it('saves a body whose only behaviour key is the method', async () => {
    h.authFetch.mockResolvedValue(new Response(JSON.stringify({ settings: { ...settings, auto_assign_method: 'fewest_open' } })));
    expect((await saveBehaviour(settings, 'auto_assign_method', 'fewest_open')).auto_assign_method).toBe('fewest_open');
    const [url, init] = h.authFetch.mock.calls[0];
    const body = JSON.parse(init.body);
    expect([url, init.method]).toEqual(['/api/inbox/settings', 'PUT']);
    expect(INBOX_BEHAVIOUR_KEYS.filter((key) => key in body)).toEqual(['auto_assign_method']);
    expect(body.auto_assign_method).toBe('fewest_open');
    expect(body).not.toHaveProperty('away_reply_mode');
  });
});

// Settings › Channels › Messenger (v2.3-f): the login's return address, every error code's sentence, what a connect answer
// means, the Page picker and one row per Page for admins and members. Rendered statically (no DOM in this suite).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { MessengerPageView, PageChoice } from '@/lib/messenger/connection';

const h = vi.hoisted(() => ({ canEdit: true, canMake: true, available: true, automation: undefined as boolean | undefined, params: '' }));
vi.mock('@/hooks/use-can', () => ({ useCan: (action: string, area?: string) => (action === 'send-messages' && area === 'automation' ? h.canMake : h.canEdit) }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'w1', accountRole: 'admin' }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({
  ChannelsSaveError: class extends Error {},
  useWorkspaceChannels: () => ({ data: { messenger: { available: h.available, automation: h.automation, unavailableReason: null, inUse: true } }, refresh: vi.fn() }),
}));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (iso: string) => iso }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('../flows-card', () => ({ ChannelFlowsCard: (props: { channel: string; canCreate: boolean }) => <i data-flows={`${props.channel}:${props.canCreate}`} /> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn(), forward: vi.fn() }), useSearchParams: () => new URLSearchParams(h.params) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { answerErrorKey, errorKey, pageErrorKey } from './messenger-errors';
import { blockedReason, PICK_MAX, PickerView, readConnectAnswer } from './messenger-picker';
import { loginUrl, MessengerSection, PageRow, readReturn, withoutReturn } from './messenger-section';

const T = en.Settings.messenger;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} onError={(error) => { if (error.code === 'MISSING_MESSAGE') throw error; }}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
).replaceAll('&#x27;', "'");
const page = (over: Partial<MessengerPageView> = {}): MessengerPageView => ({ id: 'row-1', pageId: '111', name: 'Main shop', status: 'active', missingPermissions: [],
  connectedAt: '2026-12-01T00:00:00.000Z', disconnectedAt: null, lastWebhookAt: null, lastErrorCode: null, ...over });
const row = (over: Partial<MessengerPageView> = {}, props: Partial<React.ComponentProps<typeof PageRow>> = {}) =>
  render(<PageRow page={page(over)} canEdit canConnect busy={null} onReconnect={vi.fn()} onCheck={vi.fn()} onDisconnect={vi.fn()} {...props} />);
const choice = (n: number, over: Partial<PageChoice> = {}): PageChoice => ({ pageId: String(n), name: `Page ${n}`, connectable: true, missingTasks: [], ...over });
const picker = (props: Partial<React.ComponentProps<typeof PickerView>> = {}) =>
  render(<PickerView choices={[choice(1), choice(2)]} ticked={[]} failed={{}} error={null} connecting={0} connectedIds={new Set()} locked={false} loginBusy={false}
    onTick={vi.fn()} onConnect={vi.fn()} onLogin={vi.fn()} {...props} />);
const count = (html: string, part: string) => html.split(part).length - 1;

beforeEach(() => { h.canEdit = true; h.canMake = true; h.available = true; h.automation = undefined; h.params = ''; });

describe('the login coming back', () => {
  it('reads select and error once and takes both out of the address, nothing else', () => {
    expect(readReturn(new URLSearchParams('tab=messenger&messenger=select'))).toEqual({ select: true, error: null });
    expect(readReturn(new URLSearchParams('tab=messenger&messenger=error&code=denied'))).toEqual({ select: false, error: 'errors.denied' });
    expect(readReturn(new URLSearchParams('tab=messenger&messenger=error&code=<b>x'))).toEqual({ select: false, error: 'errors.generic' });
    expect(readReturn(new URLSearchParams('tab=messenger&code=denied'))).toEqual({ select: false, error: null });
    expect(withoutReturn(new URLSearchParams('tab=messenger&messenger=error&code=denied&x=1'))).toBe('/settings?tab=messenger&x=1');
  });

  it('goes to Facebook only', () => {
    const facebook = 'https://www.facebook.com/v27.0/dialog/oauth?state=x';
    expect(loginUrl({ url: facebook })).toBe(facebook);
    for (const url of ['http://www.facebook.com/x', 'https://www.facebook.com.example.com/x', 'https://facebook.com/x', 'javascript:alert(1)', '/settings', undefined, 1])
      expect(loginUrl({ url }), String(url)).toBeNull();
  });

  it('shows the sentence of a failed login, and the picker only to an admin', () => {
    h.params = 'tab=messenger&messenger=error&code=denied';
    expect(render(<MessengerSection />)).toContain(T.errors.denied);
    h.params = 'tab=messenger&messenger=select';
    expect(render(<MessengerSection />)).toContain('messenger-picker');
    h.canEdit = false;
    expect(render(<MessengerSection />)).not.toContain('messenger-picker');
  });
});

it('shows the Flows card only while Messenger automation is on (v2.3-g)', () => {
  expect(render(<MessengerSection />)).not.toContain('data-flows');
  h.automation = true;
  expect(render(<MessengerSection />)).toContain('data-flows="messenger:true"');
});

it('offers a new flow to whom the server lets make one: an agent too, a viewer not, nobody without the plan', () => {
  h.automation = true;
  h.canEdit = false;
  expect(render(<MessengerSection />)).toContain('data-flows="messenger:true"');
  h.canMake = false;
  expect(render(<MessengerSection />)).toContain('data-flows="messenger:false"');
  h.canMake = true;
  h.available = false;
  expect(render(<MessengerSection />)).toContain('data-flows="messenger:false"');
});

describe('error codes', () => {
  it('gives every code of the routes and the callback its own sentence', async () => {
    const { readFileSync } = await import('node:fs');
    // The part of errors.ts before sending: what the settings routes can answer.
    const codes = [...readFileSync('src/lib/messenger/errors.ts', 'utf8').split('// Sending')[0].matchAll(/^ {2}([a-z_]+): \d{3},/gm)].map((match) => match[1]);
    expect(codes.length).toBeGreaterThan(7);
    for (const code of [...codes, 'rate_limited', 'meta_error', 'save_failed', 'plan_limit', 'signed_out', 'denied']) {
      expect(errorKey(code), code).toBe(`errors.${code}`);
      expect(T.errors[code as keyof typeof T.errors], code).toBeTruthy();
    }
  });
  it('never shows a server sentence: our limit, the demo workspace and the rest have their own', () => {
    expect(answerErrorKey({ error: 'Too many requests', retry_after_seconds: 40 })).toBe('errors.tooMany');
    expect(answerErrorKey({ error: 'rate_limited' })).toBe('errors.rate_limited');
    expect(answerErrorKey({ error: 'No', code: 'demo_workspace' })).toBe('errors.demo');
    expect(answerErrorKey({ error: 'Forbidden' })).toBe('errors.generic');
    expect(pageErrorKey('not_found')).toBe('errors.pageNotShared');
  });
});

describe('readConnectAnswer', () => {
  it('keeps what was connected and the reason of each Page that was not', () => {
    expect(readConnectAnswer(true, { connected: [{ id: 'r', pageId: '1' }], failed: [{ pageId: '2', code: 'page_in_use' }] }))
      .toEqual({ connected: ['1'], failed: { 2: 'errors.page_in_use' }, error: null });
    expect(readConnectAnswer(false, { error: 'page_busy', failed: [{ pageId: '2', code: 'page_busy' }] }))
      .toEqual({ connected: [], failed: { 2: 'errors.page_busy' }, error: null });
  });
  it('says one sentence without a reason per Page, and that the outcome is not known without an answer of ours', () => {
    expect(readConnectAnswer(false, { error: 'state_mismatch' })).toEqual({ connected: [], failed: {}, error: 'errors.state_mismatch' });
    expect(readConnectAnswer(false, {}).error).toBe('noAnswer');
  });
});

describe('PickerView', () => {
  it('greys a Page that cannot be connected and says why', () => {
    const blocked = choice(2, { connectable: false, missingTasks: ['MODERATE'] });
    expect(blockedReason(blocked)).toBe('missingTasks');
    expect(blockedReason(choice(3, { connectable: false }))).toBe('noAccess');
    const html = picker({ choices: [choice(1), blocked, choice(3, { connectable: false })], connectedIds: new Set(['1']) });
    expect(html).toContain(T.missingTasks);
    expect(html).toContain(T.noAccess);
    expect(html).toContain(T.pickConnected);
    expect(count(html, 'aria-disabled="true"')).toBe(2);
  });
  it('takes ten at a time: the rest is greyed and the line says how to go on', () => {
    const choices = Array.from({ length: 12 }, (_, i) => choice(i));
    const html = picker({ choices, ticked: choices.slice(0, PICK_MAX).map((c) => c.pageId) });
    expect(count(html, 'aria-disabled="true"')).toBe(2);
    expect(html).toContain('Connect 10 Pages');
    expect(html).toContain('That is the most for one time (10)');
  });
  it('locks everything while it connects and shows the progress', () => {
    const html = picker({ ticked: ['1', '2'], connecting: 2, locked: true });
    expect(count(html, 'aria-disabled="true"')).toBe(2);
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(html).toContain('Connecting 2 Pages. This can take a few minutes. Keep this page open.');
  });
  it('shows a failed Page its reason, and offers the login when it has ended or shared nothing', () => {
    expect(picker({ failed: { 2: 'errors.page_in_use' } })).toContain(T.errors.page_in_use);
    expect(picker()).not.toContain(T.loginAgain);
    expect(picker({ error: 'errors.state_mismatch' })).toContain(T.loginAgain);
    expect(picker({ choices: [] })).toContain(T.noPagesShared);
  });
});

describe('PageRow', () => {
  it('shows name, state and last message; a broken Page says what to do and offers Reconnect', () => {
    expect(row({ lastWebhookAt: 'YESTERDAY' })).toContain('Last message received YESTERDAY');
    expect(row({ name: null })).toContain('111');
    expect(row()).not.toContain(`>${T.reconnect}<`);
    for (const [status, help] of [['token_invalid', T.tokenInvalidHelp], ['permission_missing', T.permissionMissingHelp], ['disconnected', T.disconnectedHelp]] as const) {
      const html = row({ status });
      expect(html).toContain(help);
      expect(html).toContain(`>${T.reconnect}<`);
    }
  });
  it('is read-only for members', () => {
    expect(row({ status: 'token_invalid' }, { canEdit: false })).not.toContain('<button');
  });
});

describe('MessengerSection', () => {
  it('offers Connect to admins, a plan notice without the feature, and nothing to press to members', () => {
    expect(render(<MessengerSection />)).toContain(T.connect);
    h.available = false;
    expect(render(<MessengerSection />)).toContain('messenger-plan-locked');
    h.canEdit = false;
    const html = render(<MessengerSection />);
    expect(html).toContain(T.memberReadOnly);
    expect(html).not.toContain(T.connect);
    expect(html).not.toContain('messenger-plan-locked');
  });
});

// Settings › Instagram: which ways to connect are offered (the chooser), the
// unchanged default and Reconnect choice, the gentle no-Page check on a
// Unified account, and the fixed URL prefix each start may send the browser to.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import type { InstagramAccountView } from '@/lib/instagram/connection';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (iso: string) => iso }) }));

import { AccountRow, START, defaultMethod, needsPageCheck, reconnectMethod, showsExpiry, type ConnectMethod } from './instagram-card';
import { InstagramSummaryCard } from './instagram-summary-card';
import { chooserOptions } from './instagram-connect-chooser';

type Enabled = Parameters<typeof defaultMethod>[0];
const status = (over: Partial<Enabled> = {}): Enabled => ({ enabled: true, appId: '1', humanAgentEnabled: false, accounts: [], ...over });

const account = (over: Partial<InstagramAccountView> = {}): InstagramAccountView => ({
  id: 'acc-1', igUserId: '1784', username: 'shop', name: null, status: 'active', connectionKind: 'unified',
  facebookPageId: null, lastWebhookAt: null, accessExpiresAt: null, unsupportedEventCount: 0,
  missingScopes: { dm: [], comments: [] },
  ...over,
} as InstagramAccountView);

const renderRow = (a: InstagramAccountView, opts: { canEdit?: boolean; page?: boolean } = {}) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <AccountRow account={a} selected onSelect={vi.fn()} canEdit={opts.canEdit ?? true} busy={null} onReconnect={vi.fn()} onDisconnect={vi.fn()} onCheck={vi.fn()}
        onConnectPage={opts.page === false ? undefined : vi.fn()} />
      <InstagramSummaryCard account={a} canEdit={opts.canEdit ?? true} busy={null} onCheck={vi.fn()} />
    </NextIntlClientProvider>,
  );

describe('chooserOptions', () => {
  it('offers the Page configuration first, then Unified Login, when both are set', () => {
    expect(chooserOptions({ unifiedAvailable: true, unifiedPageAvailable: true, instagramLoginAvailable: true })).toEqual(['unified_page', 'unified']);
  });
  it('offers Unified Login alone without the Page configuration (no chooser)', () => {
    expect(chooserOptions({ unifiedAvailable: true, unifiedPageAvailable: false, instagramLoginAvailable: true })).toEqual(['unified']);
  });
  it('offers Instagram Login only when Unified Login is not configured', () => {
    expect(chooserOptions({ unifiedAvailable: false, unifiedPageAvailable: false, instagramLoginAvailable: true })).toEqual(['instagram_login']);
    expect(chooserOptions({ unifiedAvailable: false, unifiedPageAvailable: true, instagramLoginAvailable: true })).toEqual(['instagram_login']);
  });
  it('agrees with the default method whenever there is a single way (the chooser is skipped)', () => {
    for (const s of [status({ unifiedAvailable: true }), status({ instagramLoginAvailable: true }), status()]) {
      const options = chooserOptions(s);
      expect(options).toHaveLength(1);
      expect(options[0]).toBe(defaultMethod(s));
    }
  });
});

describe('defaultMethod and reconnectMethod (unchanged)', () => {
  it('defaults to Unified Login when configured, else Instagram Login', () => {
    expect(defaultMethod(status({ unifiedAvailable: true, unifiedPageAvailable: true }))).toBe('unified');
    expect(defaultMethod(status({ instagramLoginAvailable: true }))).toBe('instagram_login');
  });
  it('reconnects the way the account was connected when still offered', () => {
    const both = status({ unifiedAvailable: true, unifiedPageAvailable: true });
    expect(reconnectMethod(both, { connectionKind: 'unified', facebookPageId: 'p1' })).toBe('unified_page');
    expect(reconnectMethod(both, { connectionKind: 'unified', facebookPageId: null })).toBe('unified');
    expect(reconnectMethod(status({ unifiedAvailable: true }), { connectionKind: 'unified', facebookPageId: 'p1' })).toBe('unified');
    expect(reconnectMethod(status({ pageLoginAvailable: true }), { connectionKind: 'facebook_page', facebookPageId: 'p1' })).toBe('facebook_page');
    expect(reconnectMethod(status({ instagramLoginAvailable: true }), { connectionKind: 'instagram_login', facebookPageId: null })).toBe('instagram_login');
    expect(reconnectMethod(status({ unifiedAvailable: true, instagramLoginAvailable: false }), { connectionKind: 'instagram_login', facebookPageId: null })).toBe('unified');
  });
});

describe('the no-Page check', () => {
  it('applies only to an active Unified account with no Page and no message yet', () => {
    expect(needsPageCheck(account())).toBe(true);
    expect(needsPageCheck(account({ facebookPageId: 'p1' }))).toBe(false);
    expect(needsPageCheck(account({ lastWebhookAt: '2026-12-05T10:00:00Z' }))).toBe(false);
    expect(needsPageCheck(account({ status: 'token_invalid' }))).toBe(false);
    expect(needsPageCheck(account({ status: 'disconnected' }))).toBe(false);
    expect(needsPageCheck(account({ connectionKind: 'instagram_login' }))).toBe(false);
    expect(needsPageCheck(account({ connectionKind: 'facebook_page', facebookPageId: null }))).toBe(false);
  });

  it('renders the check with the reconnect action for an admin when the Page configuration is offered', () => {
    const html = renderRow(account());
    expect(html).toContain('data-testid="instagram-page-check"');
    expect(html).toContain('Settings.instagram.pageCheck');
    expect(html).toContain('Settings.instagram.reconnectWithPage');
    expect(html).toContain('Settings.instagram.testDm');
  });

  it('falls back to the messages hint, with no button, when the Page configuration is not offered', () => {
    const html = renderRow(account(), { page: false });
    expect(html).toContain('Settings.instagram.pageCheckMessages');
    expect(html).not.toContain('Settings.instagram.reconnectWithPage');
  });

  it('shows members the check without the action', () => {
    const html = renderRow(account(), { canEdit: false });
    expect(html).toContain('Settings.instagram.pageCheck');
    expect(html).not.toContain('Settings.instagram.reconnectWithPage');
  });

  it('disappears once a message has arrived, and never shows for a Page-linked or expired account', () => {
    for (const a of [account({ lastWebhookAt: '2026-12-05T10:00:00Z' }), account({ facebookPageId: 'p1' }), account({ status: 'token_invalid' })]) {
      expect(renderRow(a)).not.toContain('instagram-page-check');
    }
    expect(renderRow(account({ lastWebhookAt: '2026-12-05T10:00:00Z' }))).toContain('2026-12-05T10:00:00Z');
    expect(renderRow(account({ status: 'token_invalid' }))).toContain('Settings.instagram.neverReceived');
  });
});

describe('the access expiry line', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  const login = (accessExpiresAt: string | null, over: Partial<InstagramAccountView> = {}) =>
    account({ connectionKind: 'instagram_login', accessExpiresAt, ...over });

  it('shows only for an Instagram Login account whose access ends within 7 days', () => {
    expect(showsExpiry(login('2026-12-20T00:00:00Z'), now)).toBe(true);
    expect(showsExpiry(login('2026-12-10T00:00:00Z'), now)).toBe(true);
    expect(showsExpiry(login('2027-01-28T00:00:00Z'), now)).toBe(false);
    expect(showsExpiry(login(null), now)).toBe(false);
    expect(showsExpiry(login('2026-12-20T00:00:00Z', { status: 'disconnected' }), now)).toBe(false);
    expect(showsExpiry(account({ accessExpiresAt: '2026-12-20T00:00:00Z' }), now)).toBe(false);
  });

  it('is not rendered while access is far from expiring', () => {
    expect(renderRow(login('2099-01-01T00:00:00Z'))).not.toContain('Settings.instagram.accessExpires');
  });
});

describe('START (open-redirect guard)', () => {
  const allowed = (method: ConnectMethod, url: string) => url.startsWith(START[method].prefix);

  it('pins each method to a fixed https prefix on Instagram or Facebook', () => {
    expect(START.instagram_login.prefix).toBe('https://www.instagram.com/oauth/authorize');
    for (const m of ['unified', 'unified_page', 'facebook_page'] as const) expect(START[m].prefix).toBe('https://www.facebook.com/');
    expect(START.unified_page.path).toBe(START.unified.path);
  });

  it('refuses look-alike and foreign hosts for every method', () => {
    for (const m of Object.keys(START) as ConnectMethod[]) {
      expect(allowed(m, 'https://evil.test/dialog')).toBe(false);
      expect(allowed(m, 'https://www.facebook.com.evil.test/')).toBe(false);
      expect(allowed(m, 'http://www.facebook.com/v27.0/dialog/oauth')).toBe(false);
      expect(allowed(m, 'javascript:alert(1)')).toBe(false);
    }
    expect(allowed('unified_page', 'https://www.facebook.com/v27.0/dialog/oauth?client_id=1')).toBe(true);
    expect(allowed('instagram_login', 'https://www.facebook.com/v27.0/dialog/oauth')).toBe(false);
  });
});

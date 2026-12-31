import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const state = vi.hoisted(() => ({ enabled: true, admin: true, authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: state.authFetch }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ limited: false, roleFor: () => 'admin', isOpen: () => true }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => state.admin }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('./use-instagram-accounts', () => ({ useCollabInvitesEnabled: () => state.enabled }));

import { COLLAB_ERRORS, type CollabInvite } from '@/lib/instagram/collab-invites';
import { CollabInvitesCard, failureOf, InviteItem } from './collab-invites-card';

const t = messages.Instagram.collabInvites;
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);
const account = (id: string, connectionKind = 'unified', status = 'active') => ({ id, username: id, status, label: `@${id}`, connectionKind });
const item = (extra: Partial<CollabInvite> = {}) => render(
  <InviteItem invite={{ media_id: '1', owner: 'rose', caption: 'Launch', picture_url: 'https://scontent.cdninstagram.com/1.jpg', ...extra }} busy={false} disabled={false} onAnswer={() => {}} />);

beforeEach(() => { state.enabled = true; state.admin = true; });

describe('CollabInvitesCard', () => {
  it('waits for a click before it asks Instagram', () => {
    const html = render(<CollabInvitesCard accounts={[account('shop')]} />);
    expect(html).toContain(t.show);
    expect(html).not.toContain('@shop');
    expect(state.authFetch).not.toHaveBeenCalled();
  });

  it('is gone while the switch is off, for members who are not admins and without a connected account', () => {
    expect(render(<CollabInvitesCard accounts={[account('shop', 'unified', 'disconnected')]} />)).toBe('');
    state.admin = false;
    expect(render(<CollabInvitesCard accounts={[account('shop')]} />)).toBe('');
    state.admin = true;
    state.enabled = false;
    expect(render(<CollabInvitesCard accounts={[account('shop')]} />)).toBe('');
  });

  it.each(['instagram_login', 'facebook_page'])('an account connected with %s sees why not and the way to connect again', (kind) => {
    const html = render(<CollabInvitesCard accounts={[account('shop', kind)]} />);
    expect(html).toContain(t.errors.other_login);
    expect(html).toContain('href="/settings?tab=instagram"');
    expect(html).not.toContain(t.show);
  });

  it('two accounts have their names above their own list', () => {
    const html = render(<CollabInvitesCard accounts={[account('shop'), account('studio')]} />);
    expect(html).toContain('@shop');
    expect(html).toContain('@studio');
  });
});

describe('InviteItem', () => {
  it('shows owner, text and picture, and names the buttons for a screen reader', () => {
    const html = item();
    for (const part of ['@rose', 'Launch', 'src="https://scontent.cdninstagram.com/1.jpg"', 'no-referrer', 'aria-label="Accept: @rose"', 'aria-label="Decline: @rose"'])
      expect(html).toContain(part);
  });
  it('says what is missing', () => {
    const html = item({ owner: null, caption: null, picture_url: null });
    expect(html).toContain(t.unknownOwner);
    expect(html).toContain(t.noText);
    expect(html).not.toContain('<img');
  });
});

it('every refusal has its own text', () => {
  expect(Object.keys(t.errors).sort()).toEqual([...COLLAB_ERRORS].sort());
  expect(new Set(Object.values(t.errors)).size).toBe(COLLAB_ERRORS.length);
});

it('failureOf knows the codes, and calls everything else unknown', () => {
  expect(failureOf(422, { code: 'refused' })).toBe('refused');
  expect(failureOf(429, { error: 'Too many' })).toBe('busy');
  expect(failureOf(403, { error: 'x' })).toBe('forbidden');
  expect(failureOf(404, { code: 'not_available' })).toBe('not_found');
  // Our own refusals never name Instagram and never read the list again.
  expect(failureOf(401, { error: 'x' })).toBe('signed_out');
  expect(failureOf(402, { code: 'plan_limit' })).toBe('plan');
  expect(failureOf(500, null)).toBe('failed');
  expect(failureOf(422, { code: 'constructor' })).toBe('failed');
  for (const code of ['signed_out', 'plan', 'failed'] as const) expect(t.errors[code]).not.toMatch(/Instagram/);
  // Nobody knows whether these reached Meta.
  for (const status of [408, 502, 503, 504]) expect(failureOf(status, null), String(status)).toBeNull();
});

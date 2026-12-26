import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ closed: [] as string[] }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: (href: string) => !h.closed.some((path) => href.startsWith(path)) }) }));

import type { NeedsReviewItem } from '@/lib/needs-review/review';
import en from '../../../messages/en.json';
import { NeedsReviewRow } from './needs-review-panel';

const t = en.NeedsReview;
const row = (over: Partial<NeedsReviewItem>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>
    <NeedsReviewRow busy={false} onResolve={() => {}} item={{
      id: '1', kind: 'order', reason: 'outcome_unknown', contact: { id: 'k', name: 'Asha' }, conversation_id: null, created_at: '2027-01-01T10:00:00.000Z', can_send_again: true, ...over,
    }} />
  </NextIntlClientProvider>);

describe('a row of Needs review', () => {
  it('asks about a send whether it arrived', () => {
    const html = row({});
    for (const text of [t.kinds.order, t.wasSent, t.sendAgain]) expect(html).toContain(text);
    expect(html).not.toContain(t.openCall);
  });

  it('sends a member with a captured field to its call, and never speaks of sending', () => {
    const html = row({ kind: 'voice_field', reason: 'waiting_approval', can_send_again: false, call_id: 'c1' });
    for (const text of [t.kinds.voice_field, t.reasons.waiting_approval, 'Asha', 'href="/inbox/calls/ai/c1"', t.openCall]) expect(html).toContain(text);
    expect(html).not.toContain('<button');
    for (const text of [t.wasSent, t.sendAgain, t.markNotSent]) expect(html).not.toContain(text);
  });

  it('names an unfinished step of an AI call, links to it, and only offers to close it', () => {
    const html = row({ kind: 'voice_action', reason: 'unfinished', contact: null, can_send_again: false, call_id: 'c1', voice_action: 'hand_off' });
    for (const text of [t.kinds.voice_action, en.Voice.actions.items.hand_off.name, t.reasons.unfinished, 'href="/inbox/calls/ai/c1"', t.markHandled]) expect(html).toContain(text);
    for (const text of [t.wasSent, t.sendAgain, t.markNotSent]) expect(html).not.toContain(text);
    expect(row({ kind: 'voice_action', reason: 'unfinished', voice_action: 'gone_action' })).toContain(t.kinds.voice_action);
  });

  it('links to a contact or a call only when a custom role opens those pages', () => {
    h.closed = ['/contacts', '/inbox/calls'];
    const html = row({ kind: 'voice_field', reason: 'waiting_approval', can_send_again: false, call_id: 'c1' });
    h.closed = [];
    expect(html).toContain('Asha');
    expect(html).not.toContain('href=');
  });
});

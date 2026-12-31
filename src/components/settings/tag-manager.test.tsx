// The tag page (A07, 150): every member sees the tags of colleagues, the window sends only what changed, and the emoji is a picture beside the name.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), tools: { on: true } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<object>()), authFetch: h.authFetch }));
vi.mock('@/components/contacts/contact-columns', async (original) => ({ ...(await original<object>()), useContactTools: () => h.tools.on }));

import { TagUses } from '@/components/contacts/tag-bulk-dialog';
import { TagMark } from '@/components/contacts/tag-mark';
import type { DataClient } from '@/lib/data/types';
import en from '../../../messages/en.json';
import { isEmojiOrEmpty, readTags, tagChanges } from './tag-manager';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const tag = { id: 't1', name: 'VIP', color: '#ef4444', category: 'Value', emoji: '⭐', description: 'Big orders', created_at: '2026-01-01' };

beforeEach(() => { h.authFetch.mockReset(); h.tools.on = true; });

describe('reading the tags', () => {
  it('asks for the whole workspace, not only for own tags, while the switch is off', async () => {
    const calls: unknown[][] = [];
    const colleague = { ...tag, user_id: 'colleague' };
    const query: Record<string, unknown> = { then: (done: (r: unknown) => void) => done({ data: [colleague], error: null }) };
    for (const step of ['select', 'eq', 'order']) query[step] = (...args: unknown[]) => { calls.push([step, ...args]); return query; };
    const db = { from: () => query } as unknown as DataClient;
    expect(await readTags(db, false)).toEqual([colleague]);
    expect(calls.map(([step]) => step)).toEqual(['select', 'order']);
    expect(h.authFetch).not.toHaveBeenCalled();
  });

  it('reads the list with the number of contacts while it is on, and does not take a refusal for an empty list', async () => {
    h.authFetch.mockResolvedValueOnce(Response.json({ tags: [{ ...tag, contacts: 3 }] }));
    expect(await readTags({} as DataClient, true)).toEqual([{ ...tag, contacts: 3 }]);
    expect(h.authFetch.mock.calls[0][0]).toBe('/api/tags');
    h.authFetch.mockResolvedValueOnce(Response.json({ error: 'x' }, { status: 500 }));
    await expect(readTags({} as DataClient, true)).rejects.toThrow();
  });
});

describe('the window of a tag', () => {
  const form = { name: 'VIP', color: '#ef4444', category: 'Value', emoji: '⭐', description: 'Big orders' };
  it('sends only what changed, and null for what was emptied', () => {
    expect(tagChanges(tag, form)).toEqual({});
    expect(tagChanges(tag, { ...form, name: ' Gold ', emoji: '', description: ' ' })).toEqual({ name: 'Gold', emoji: null, description: null });
    expect(tagChanges({ ...tag, emoji: null }, { ...form, emoji: '🎉', color: '#3b82f6' })).toEqual({ emoji: '🎉', color: '#3b82f6' });
  });

  it('takes one emoji, also a flag or a family, and nothing else', () => {
    for (const good of ['', ' ', '⭐', '❤️', '🇮🇳', '👨‍👩‍👧', '👍🏽']) expect(isEmojiOrEmpty(good), good).toBe(true);
    for (const bad of ['a', '⭐⭐', '⭐ VIP', '1']) expect(isEmojiOrEmpty(bad), bad).toBe(false);
  });
});

describe('the mark', () => {
  it('is the emoji, hidden from screen readers', () => {
    const html = render(<TagMark tag={tag} />);
    expect(html).toContain('⭐');
    expect(html).toContain('aria-hidden="true"');
  });

  it('is the dot without an emoji, and while the switch is off', () => {
    expect(render(<TagMark tag={{ ...tag, emoji: null }} />)).toContain('background-color:#ef4444');
    h.tools.on = false;
    const html = render(<TagMark tag={tag} />);
    expect(html).toContain('background-color:#ef4444');
    expect(html).not.toContain('⭐');
  });
});

it('names the contacts and the uses of a tag, and how many more there are', () => {
  const html = render(<TagUses usage={[
    { id: 't1', name: 'VIP', contacts: 1, used_by_total: 5, used_by: [{ kind: 'segment', id: 's', name: 'Big spenders' }, { kind: 'automation', id: 'a', name: 'Welcome' }] },
    { id: 't2', name: 'Old', contacts: 0, used_by_total: 0, used_by: [] },
  ]} />).split(/<[^>]+>/).join('');
  expect(html).toBe('VIP1 contactSegment: Big spendersRule: Welcome+3 moreOld0 contactsNot used anywhere else');
});

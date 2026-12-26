// ca2-a: the captured fields of AI calls on the call page, in the waiting list and in the agent's settings, with the real texts.
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ mayWrite: true, closed: false }));
vi.mock('next/navigation', () => ({ notFound: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: (action: string, area?: string) => action === 'send-messages' && area === 'contacts' && h.mayWrite }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: (href: string) => !(h.closed && href.startsWith('/contacts/')) }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));

import { VOICE_OUTCOMES, VOICE_SENTIMENTS } from '@/lib/voice/capture-rules';
import { MAX_CAPTURE_FIELDS, type CallCapture, type CapturedField, type CaptureSettingsPage } from '@/lib/voice/captures';
import en from '../../../messages/en.json';
import { CallCaptureView, fetchCapture } from './call-capture';
import { CaptureSettingsForm, fetchCaptureSettings, keepChoices, MAX_FIELDS } from './capture-settings';
import { CapturedFieldList, decide } from './captured-field-row';
import { fetchUpTo, fetchWaiting, nextPage, type Shown, WaitingCapturesView, withDecision, withRead } from './waiting-captures';

const c = en.Voice.capture;
const heard = (over: Partial<CapturedField> = {}): CapturedField => ({
  id: 'f1', call_id: 'c1', field: 'city', label: null, type: 'text', value: 'Pune', current_value: null, old_value: null, confidence: 0.9, turns: [3],
  quote: 'I live in Pune', state: 'proposed', reason: 'auto_off', contact: { id: 'k', name: 'Asha' }, decided_by: null, decided_at: null,
  created_at: '2027-01-01T10:00:00.000Z', can_approve: true, can_undo: false, ...over,
  open: over.open ?? (over.state ?? 'proposed') === 'proposed',
});
/** A text that is missing from the catalogue fails the test. */
const render = (node: React.ReactNode, locale = 'en', messages: object = en) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC" onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);
const row = (over?: Partial<CapturedField>) => render(<CapturedFieldList fields={[heard(over)]} onChange={() => {}} inList />);
const actions = (html: string) => [...html.matchAll(/data-capture-action="(\w+)"/g)].map((m) => m[1]);
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const sent = (fetcher: ReturnType<typeof vi.fn>, call = 0) => JSON.parse((fetcher.mock.calls[call][1] as RequestInit).body as string) as unknown;

describe('a decision', () => {
  it('approves with the value that is shown, also when that is none', async () => {
    const approved = heard({ state: 'approved' });
    for (const shown of ['Mumbai', null]) {
      const fetcher = vi.fn().mockResolvedValue(answer(200, { field: approved }));
      expect(await decide(fetcher, heard({ current_value: shown }), 'approve')).toEqual({ field: approved, problem: null });
      expect(fetcher.mock.calls[0][0]).toBe('/api/voice/captures/f1');
      expect(sent(fetcher)).toEqual({ action: 'approve', seen_value: shown });
    }
  });

  it('reads the field again when the contact changed, and approves nothing by itself; the next approval carries the new value', async () => {
    const now = heard({ current_value: 'Delhi' });
    const fetcher = vi.fn().mockResolvedValueOnce(answer(409, { code: 'value_changed' })).mockResolvedValueOnce(answer(200, { summary: null, fields: [heard({ id: 'x' }), now] }));
    const result = await decide(fetcher, heard({ current_value: 'Mumbai' }), 'approve');
    expect(result).toEqual({ field: now, problem: 'changed' });
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['/api/voice/captures/f1', '/api/voice/calls/c1/capture']);
    const again = vi.fn().mockResolvedValue(answer(200, { field: now }));
    await decide(again, result.field, 'approve');
    expect(sent(again)).toEqual({ action: 'approve', seen_value: 'Delhi' });
  });

  it('has a sentence for every refusal, and offers nothing for a field that is gone', async () => {
    const refused = async (code: string, action: 'approve' | 'undo' = 'approve') => (await decide(
      vi.fn().mockResolvedValueOnce(answer(409, { code })).mockResolvedValueOnce(answer(200, { fields: [heard()] })), heard(), action)).problem;
    expect(await refused('value_changed', 'undo')).toBe('undoChanged');
    expect(await refused('already_decided')).toBe('decided');
    expect(await refused('not_undoable', 'undo')).toBe('decided');
    expect(await refused('no_contact')).toBe('noContact');
    expect(await refused('field_gone')).toBe('fieldGone');
    expect(await decide(vi.fn().mockImplementation(async () => answer(404)), heard(), 'reject')).toMatchObject({ problem: 'gone', field: { open: false, can_approve: false } });
    expect(await decide(vi.fn().mockResolvedValue(answer(500)), heard(), 'reject')).toEqual({ field: heard(), problem: 'failed' });
    expect(await decide(vi.fn().mockRejectedValue(new Error('offline')), heard(), 'undo')).toMatchObject({ problem: 'failed' });
  });
});

describe('a captured field', () => {
  it('shows the value beside the one on the contact, with the words as proof and the call', () => {
    const html = row();
    for (const text of [c.fields.city, 'Pune', c.empty, 'I live in Pune', 'Asha', 'href="/inbox/calls/ai/c1"']) expect(html).toContain(text);
    expect(actions(html)).toEqual(['approve', 'reject']);
    expect(html).not.toContain('data-capture-replaces');
  });

  it('says that approving replaces another value, and ties that to the button', () => {
    const html = row({ current_value: 'Mumbai' });
    expect(html).toContain('Approving replaces “<bdi class="font-medium">Mumbai</bdi>”');
    const id = /<p id="([^"]+-replaces)"/.exec(html)![1];
    expect(/<button[^>]*data-capture-action="approve"[^>]*>/.exec(html)![0]).toContain(id);
    // The same value again replaces nothing.
    expect(row({ current_value: 'Pune' })).not.toContain('data-capture-replaces');
  });

  it('offers what the server allows for its state', () => {
    expect(actions(row({ contact: null, can_approve: false }))).toEqual(['reject']);
    expect(row({ contact: null, can_approve: false })).toContain(c.noContact);
    const saved = { can_approve: false, decided_at: '2027-01-01T11:00:00.000Z', current_value: 'Pune' };
    const written = row({ ...saved, state: 'written', can_undo: true });
    expect(actions(written)).toEqual(['undo']);
    expect(written).toContain(c.states.written);
    expect(written).not.toContain(en.Voice.calls.formerMember);
    const approved = row({ ...saved, state: 'approved', can_undo: true, old_value: 'Mumbai', decided_by: { id: 'u', name: 'Olu' } });
    for (const text of ['Olu', 'Mumbai', c.before]) expect(approved).toContain(text);
    expect(actions(row({ ...saved, state: 'undone' }))).toEqual([]);
    expect(row({ ...saved, state: 'rejected' })).toContain(en.Voice.calls.formerMember);
  });

  it('offers no decision without Use on contacts, and no link to a contact the role cannot open', () => {
    h.mayWrite = false;
    h.closed = true;
    const html = [row({ can_approve: false }), row({ state: 'written', can_approve: false, can_undo: true })];
    Object.assign(h, { mayWrite: true, closed: false });
    for (const one of html) {
      expect(actions(one)).toEqual([]);
      expect(one).toContain('Asha');
      expect(one).not.toContain('href="/contacts/');
    }
    expect(row()).toContain('href="/contacts/k"');
  });

  it('names custom and deleted fields, and shows what a caller said as text', () => {
    expect(row({ field: 'custom:9', label: 'Budget' })).toContain('Budget');
    expect(row({ field: 'custom:9', can_approve: false })).toContain(c.deletedField);
    const html = row({ value: '<img src=x>', quote: '<b>hi</b>', current_value: '<i>old</i>' });
    for (const tag of ['<img', '<b>', '<i>']) expect(html).not.toContain(tag);
  });
});

const summary: NonNullable<CallCapture['summary']> = {
  summary: 'Asha asked about prices.', outcome: 'callback', sentiment: 'positive', callback_at: '2027-01-02T10:00:00.000Z', created_at: '2027-01-01T10:05:00.000Z',
};
const page = (capture: React.ComponentProps<typeof CallCaptureView>['capture'], locale?: string, messages?: object) =>
  render(<CallCaptureView capture={capture} onChange={() => {}} onRetry={() => {}} />, locale, messages);

describe('the call page', () => {
  it('shows the summary and the fields', () => {
    const html = page({ summary, fields: [heard()], health_topic: false });
    for (const text of [summary.summary, c.outcomes.callback, c.sentiments.positive, '2027', c.title, 'Pune']) expect(html).toContain(text);
    expect(page({ summary, fields: [], health_topic: false })).toContain(c.noneHeard);
  });

  it('shows the health line, also without a summary, and then no word about fields', () => {
    expect(page({ summary, fields: [heard()], health_topic: true })).toContain(c.healthTopic);
    expect(page({ summary, fields: [heard()], health_topic: false })).not.toContain(c.healthTopic);
    for (const fields of [null, []]) {
      const alone = page({ summary: null, fields, health_topic: true });
      expect(alone).toContain(c.healthTopic);
      for (const text of [c.title, c.noneHeard, c.summary]) expect(alone).not.toContain(text);
    }
  });

  it('shows nothing while the feature is off, before the answer, and for a call that was not read', async () => {
    expect(await fetchCapture(vi.fn().mockResolvedValue(answer(404)), 'c1')).toBe('hidden');
    expect(await fetchCapture(vi.fn().mockResolvedValue(answer(403)), 'c1')).toBe('hidden');
    // Without View on contacts: the summary alone, and no word that nothing was heard.
    expect(page({ summary, fields: null, health_topic: false })).toContain(summary.summary);
    for (const text of [c.title, c.noneHeard]) expect(page({ summary, fields: null, health_topic: false })).not.toContain(text);
    for (const nothing of [page({ summary: null, fields: null, health_topic: false }), page('hidden'), page(null), page({ summary: null, fields: [], health_topic: false })]) expect(nothing).toBe('');
    expect(await fetchCapture(vi.fn().mockResolvedValue(answer(500)), 'c1')).toBe('failed');
    expect(page('failed')).toContain(c.failed);
  });
});

const waiting = (props: Partial<React.ComponentProps<typeof WaitingCapturesView>>, locale?: string, messages?: object) => render(
  <WaitingCapturesView items={null} total={0} problem={null} busy={false} onMore={() => {}} onChange={() => {}} {...props} />, locale, messages);

describe('the waiting list', () => {
  it('loads, lists, offers the rest, and says when there is nothing or no permission', async () => {
    expect(waiting({})).toContain(c.loading);
    expect(waiting({ items: [] })).toContain(c.nothing);
    expect(waiting({ problem: 'forbidden' })).toContain(c.forbidden);
    expect(waiting({ problem: 'failed' })).toContain(c.failed);
    expect(waiting({ items: [heard()], total: 1 })).not.toContain(c.more);
    expect(waiting({ items: [heard()], total: 2 })).toContain(c.more);
    expect(await fetchWaiting(vi.fn().mockResolvedValue(answer(404)), 0)).toBe('off');
  });

  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => heard({ id: `f${from + i}` }));
  const decided = (id: string) => heard({ id, state: 'approved', can_approve: false, can_undo: true });
  /** The server's waiting list, 25 a page. */
  const server = (list: CapturedField[]) => vi.fn(async (url: string) => {
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    return answer(200, { items: list.slice(page * 25, page * 25 + 25), total: list.length, page, page_size: 25 });
  });
  const more = async (shown: Shown | null, list: CapturedField[]) => {
    const read = await fetchUpTo(server(list), shown ? nextPage(shown) : 0);
    if (typeof read === 'string') throw new Error(read);
    return withRead(shown, read);
  };
  const ids = (shown: Shown) => shown.items.map((row) => row.id).sort();

  it('shows every row when a new one arrives while the page is open', async () => {
    let shown = await more(await more(null, rows(0, 50)), rows(0, 50));
    expect([shown.items.length, shown.total]).toEqual([50, 50]);
    const now = [heard({ id: 'new' }), ...rows(0, 50)];
    shown = await more(shown, now);
    expect(ids(shown)).toEqual(now.map((row) => row.id).sort());
    expect(shown.total).toBe(51);
  });

  it('shows every row when a colleague decides some, and drops those', async () => {
    const shown = await more(await more(null, rows(0, 50)), rows(5, 50));
    expect(ids(shown)).toEqual(rows(5, 50).map((row) => row.id).sort());
    expect(shown.total).toBe(45);
  });

  it('keeps rows decided here, and counts each decision once', async () => {
    let shown = withDecision(await more(null, rows(0, 50)), decided('f0'));
    expect(shown.total).toBe(49);
    // The next page now starts one row earlier.
    expect(nextPage(shown)).toBe(0);
    shown = await more(shown, rows(1, 50));
    expect([shown.items[0].state, shown.items.length, shown.total]).toEqual(['approved', 26, 49]);
    // An undo changes no total.
    expect(withDecision(shown, heard({ id: 'f0', state: 'undone', can_approve: false })).total).toBe(49);
    // The read already left out the row whose answer comes only now: it returns with its Undo, and the total stays.
    const late = withDecision(await more(shown, rows(2, 50)), decided('f1'));
    expect([late.total, late.items.filter((row) => row.id === 'f1').length]).toEqual([48, 1]);
    // A read that started before the decision still counts the row.
    const old = await more(withDecision(await more(null, rows(0, 3)), decided('f0')), rows(0, 3));
    expect([old.total, old.items[0].state, old.items.length]).toEqual([2, 'approved', 3]);
  });

  it('pages on for a member who may only look', async () => {
    const list = rows(0, 30).map((one) => ({ ...one, can_approve: false }));
    const first = await more(null, list);
    expect(nextPage(first)).toBe(1);
    const shown = await more(first, list);
    expect([shown.items.length, shown.total]).toEqual([30, 30]);
  });

  it('reports a page that fails', async () => {
    expect(await fetchUpTo(vi.fn().mockResolvedValueOnce(answer(200, { items: [], total: 0, page: 0, page_size: 25 })).mockResolvedValueOnce(answer(500)), 1)).toBe('failed');
  });
});

const settings = (over: Partial<CaptureSettingsPage> = {}): CaptureSettingsPage => ({
  capture: { fields: ['city'], auto_write: false }, can_edit: true, version: 'v1',
  options: [{ field: 'name', label: null, type: 'text' }, { field: 'city', label: null, type: 'text' }, { field: 'custom:9', label: 'Budget', type: 'number' }], ...over,
});
const form = (over?: Partial<CaptureSettingsPage>, locale?: string, messages?: object) => render(<CaptureSettingsForm agentId="a" initial={settings(over)} />, locale, messages);
const switches = (html: string) => [...html.matchAll(/<(?:button|span)[^>]*role="switch"[^>]*>/g)].map((m) => m[0]);

describe('the settings of an agent', () => {
  it('shows the fields and the automatic saving, which is off', () => {
    const html = form();
    for (const text of [c.fields.name, c.fields.city, 'Budget', c.settings.autoHint, 'data-capture-save']) expect(html).toContain(text);
    expect(switches(html).map((s) => s.includes('aria-checked="true"'))).toEqual([false, true, false, false]);
  });

  it('is read only for a member who may not change it, and hidden while the feature is off', async () => {
    const html = form({ can_edit: false });
    expect(switches(html)).toHaveLength(4);
    for (const one of switches(html)) expect(one).toMatch(/aria-disabled="true"|disabled=""/);
    expect(html).not.toContain('data-capture-save');
    expect(await fetchCaptureSettings(vi.fn().mockResolvedValue(answer(404)), 'a')).toBe('hidden');
    expect(await fetchCaptureSettings(vi.fn().mockResolvedValue(answer(500)), 'a')).toBe('failed');
  });

  it('lets only a member who may change contacts turn automatic saving on; it can always be turned off', () => {
    const autoLocked = (on: boolean) => /aria-disabled="true"|disabled=""/.test(switches(form({ capture: { fields: [], auto_write: on } })).at(-1)!);
    expect([autoLocked(false), autoLocked(true)]).toEqual([false, false]);
    h.mayWrite = false;
    try {
      expect([autoLocked(false), autoLocked(true)]).toEqual([true, false]);
    } finally {
      h.mayWrite = true;
    }
  });

  it('keeps the choices that still exist when a field was deleted meanwhile', () => {
    const { options } = settings();
    expect(keepChoices(['name', 'custom:gone', 'custom:9'], options)).toEqual(['name', 'custom:9']);
    expect(keepChoices([], options)).toEqual([]);
  });

  it('stops at the number the server accepts', () => {
    expect(MAX_FIELDS).toBe(MAX_CAPTURE_FIELDS);
    const options = Array.from({ length: 21 }, (_, i) => ({ field: `custom:${i}`, label: `F${i}`, type: 'text' as const }));
    const html = form({ options, capture: { fields: options.slice(0, 20).map((o) => o.field), auto_write: false } });
    expect(switches(html).slice(19, 21).map((s) => /aria-disabled="true"|disabled=""/.test(s))).toEqual([false, true]);
  });
});

it('every screen renders in every language', () => {
  const dir = path.join(process.cwd(), 'messages');
  const files = fs.readdirSync(dir);
  expect(files).toHaveLength(17);
  for (const file of files) {
    const messages = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as typeof en;
    const locale = file.slice(0, 2);
    const states = (['proposed', 'written', 'approved', 'rejected', 'undone'] as const).map((state) => heard({ id: state, state, current_value: 'Mumbai' }));
    for (const outcome of VOICE_OUTCOMES) expect(page({ summary: { ...summary, outcome }, fields: [], health_topic: false }, locale, messages)).toContain(messages.Voice.capture.outcomes[outcome]);
    for (const sentiment of VOICE_SENTIMENTS) expect(page({ summary: { ...summary, sentiment }, fields: states, health_topic: true }, locale, messages)).toMatch(new RegExp(`${messages.Voice.capture.healthTopic}.*Mumbai</bdi>`, 's'));
    expect(waiting({ items: states, total: 9 }, locale, messages)).toContain(messages.Voice.home.captures.title);
    expect(form({}, locale, messages)).toContain(messages.Voice.capture.settings.auto);
  }
}, 30_000);

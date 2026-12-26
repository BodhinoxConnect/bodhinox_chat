// ca2-b: what an AI agent may do during a call, in the agent's settings, with the real texts.
import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { VOICE_ACTION_NAMES, voiceAction } from '@/lib/voice/actions/registry';
import type { ActionSettingsPage } from '@/lib/voice/actions/settings';
import en from '../../../messages/en.json';
import { ActionSettingsForm, fetchActionSettings } from './action-settings';

const a = en.Voice.actions;
type Option = ActionSettingsPage['options'][number];
const page = (over: Partial<ActionSettingsPage> = {}, change: (option: Option) => Partial<Option> = () => ({})): ActionSettingsPage => ({
  actions: [], can_edit: true, version: 'v1', ...over,
  options: VOICE_ACTION_NAMES.map((name) => {
    const option: Option = { name, area: voiceAction(name).area, write: voiceAction(name).write, available: true, can_turn_on: over.can_edit ?? true };
    return { ...option, ...change(option) };
  }),
});
/** A text that is missing from the catalogue fails the test. */
const render = (initial: ActionSettingsPage, locale = 'en', messages: object = en) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC" onError={(error) => { throw error; }}>
    <ActionSettingsForm agentId="a" initial={initial} />
  </NextIntlClientProvider>);
const switches = (html: string) => [...html.matchAll(/<(?:button|span)[^>]*role="switch"[^>]*>/g)].map((m) => m[0]);
const one = (html: string, name: string) => switches(html).find((s) => s.includes(`data-action-option="${name}"`))!;
const isLocked = (s: string) => /aria-disabled="true"|disabled=""/.test(s);
const reasons = (html: string) => [...html.matchAll(/data-action-reason="(\w+)"/g)].map((m) => m[1]);
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

describe('the actions of an agent', () => {
  it('are all off at first, each with a name and an explanation, and say where they work', () => {
    const html = render(page());
    expect(switches(html)).toHaveLength(VOICE_ACTION_NAMES.length);
    for (const s of switches(html)) {
      expect(s).toContain('aria-checked="false"');
      expect(isLocked(s)).toBe(false);
    }
    for (const name of VOICE_ACTION_NAMES) {
      expect(html).toContain(`id="call-action-${name}">${a.items[name].name}<`);
      expect(html).toContain(a.items[name].hint);
      expect(one(html, name)).toContain(`aria-labelledby="call-action-${name}"`);
      expect(one(html, name)).toContain(`aria-describedby="call-action-${name}-hint"`);
    }
    for (const text of [a.title, a.intro, a.channels, 'data-action-save']) expect(html).toContain(text);
    expect(reasons(html)).toEqual([]);
  });

  it('keeps those that change something apart from those that only read', () => {
    const [reads, writes] = render(page()).split('data-action-group="writes"');
    const names = (html: string) => [...html.matchAll(/data-action-option="(\w+)"/g)].map((m) => m[1]);
    expect(names(reads)).toEqual(VOICE_ACTION_NAMES.filter((name) => !voiceAction(name).write));
    expect(names(writes)).toEqual(VOICE_ACTION_NAMES.filter((name) => voiceAction(name).write));
  });

  it('gives the reason when one cannot be turned on; it can still be turned off', () => {
    const change = ({ name, area }: Option) => ({ available: area !== 'appointments', can_turn_on: name !== 'create_deal' && name !== 'move_deal' });
    const html = render(page({ actions: ['book_appointment', 'move_deal'] }, change));
    expect(reasons(html)).toEqual(['list_slots', 'book_appointment', 'reschedule_appointment', 'cancel_appointment', 'create_deal', 'move_deal']);
    expect(html).toContain(`data-action-reason="list_slots">${a.unavailable}<`);
    expect(html).toContain(`data-action-reason="create_deal">${a.notPermitted}<`);
    expect(one(html, 'create_deal')).toContain('aria-describedby="call-action-create_deal-hint call-action-create_deal-reason"');
    expect(['list_slots', 'create_deal', 'book_appointment', 'move_deal', 'add_tag'].map((name) => isLocked(one(html, name)))).toEqual([true, true, false, false, false]);
  });

  it('are read only for a member who may not change them, and hidden while the feature is off', async () => {
    const html = render(page({ actions: ['add_tag'], can_edit: false }));
    expect(switches(html).every(isLocked)).toBe(true);
    expect(one(html, 'add_tag')).toContain('aria-checked="true"');
    expect(html).not.toContain('data-action-save');
    expect(reasons(html)).toEqual([]);
    expect(await fetchActionSettings(vi.fn().mockResolvedValue(answer(404)), 'a')).toBe('hidden');
    expect(await fetchActionSettings(vi.fn().mockResolvedValue(answer(500)), 'a')).toBe('failed');
    expect(await fetchActionSettings(vi.fn().mockRejectedValue(new Error('offline')), 'a')).toBe('failed');
    expect(await fetchActionSettings(vi.fn().mockResolvedValue(answer(200, page())), 'a')).toEqual(page());
  });

  it('render in every language', () => {
    const dir = path.join(process.cwd(), 'messages');
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(17);
    for (const file of files) {
      const messages = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as typeof en;
      const html = render(page({}, ({ write }) => ({ available: write, can_turn_on: false })), file.slice(0, 2), messages);
      for (const text of [messages.Voice.actions.channels, messages.Voice.actions.unavailable, messages.Voice.actions.items.hand_off.name]) expect(html).toContain(text);
    }
  }, 30_000);
});

// The account choice after a Unified Login: one account at a time (as before), and several ticked at once (v3.3-c).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), error: vi.fn(), success: vi.fn(), answer: null as unknown, reloads: 0 }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  // Loosely typed: this test does not need a type for every text in en.json.
  const createTranslator = (await original<typeof import('next-intl')>()).createTranslator as unknown as (o: Record<string, unknown>) => unknown;
  const messages: unknown = (await import('../../../messages/en.json')).default;
  const made = new Map<string, unknown>();
  return {
    ...(await original<typeof import('next-intl')>()),
    // One translator per namespace: the picker loads again when its texts change.
    useTranslations: (namespace: string) => {
      if (!made.has(namespace)) made.set(namespace, createTranslator({ locale: 'en', messages, namespace }));
      return made.get(namespace);
    },
  };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: h.success } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));

import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { InstagramUnifiedPicker } from './instagram-unified-picker';

const IDS = ['1784001', '1784002', '1784003'];
const ok = (i: number) => ({ instagramUserId: IDS[i], ok: true, instagramAccountId: `row-${i}` });
const failed = (i: number, code: string) => ({ instagramUserId: IDS[i], ok: false, code });

async function picker(multi?: boolean) {
  const page = mount(() => InstagramUnifiedPicker({ onConnected: () => { h.reloads++; }, multi }));
  await page.settle();
  const drawn = () => elements(page.result());
  const boxes = () => drawn().filter((e) => e.name === 'Checkbox').map((e) => e.props);
  return {
    page, drawn, boxes,
    button: () => find(drawn(), 'Button')?.props as { disabled: boolean; onClick: () => void } | undefined,
    label: () => text(find(drawn(), 'Button')?.props.children),
    line: () => text(drawn().find((e) => e.props.role === 'status')?.props.children),
    rows: () => drawn().filter((e) => e.name === 'GroupedListRow').slice(1).map((e) => [text(e.props.title), text(e.props.subtitle)]),
    state: () => boxes().map((b) => `${b.checked ? 'on' : 'off'}${b.disabled ? ' locked' : ''}`),
    tick: async (i: number, on = true) => { (boxes()[i].onCheckedChange as (v: boolean) => void)(on); await page.settle(); },
    press: async () => { (find(drawn(), 'Button')!.props.onClick as () => void)(); await page.settle(); },
  };
}
const sent = () => h.fetch.mock.calls.filter(([url]) => url === '/api/instagram/unified/connect').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  h.fetch.mockReset(); h.error.mockReset(); h.success.mockReset(); h.reloads = 0; h.answer = null;
  h.fetch.mockImplementation(async (url: string) => (url.endsWith('/accounts')
    ? Response.json({ accounts: [{ instagramUserId: IDS[0], username: 'one' }, { instagramUserId: IDS[1], username: 'two' }, { instagramUserId: IDS[2], username: null }] })
    : h.answer instanceof Error ? Promise.reject(h.answer) : h.answer instanceof Response ? h.answer : Response.json({ results: h.answer })));
});

describe('with the switch on', () => {
  it('ticks nothing at first, and names how many will be connected', async () => {
    const p = await picker(true);
    expect(p.rows()).toEqual([['@one', ''], ['@two', ''], [IDS[2], '']]);
    expect(p.state()).toEqual(['off', 'off', 'off']);
    expect([p.label(), p.button()!.disabled]).toEqual(['Connect accounts', true]);
    await p.tick(0);
    expect([p.label(), p.button()!.disabled]).toEqual(['Connect 1 account', false]);
    await p.tick(2);
    expect(p.label()).toBe('Connect 2 accounts');
    await p.tick(0, false);
    expect(p.state()).toEqual(['off', 'off', 'on']);
  });

  it('says it is working while it connects, with everything locked', async () => {
    const p = await picker(true);
    await p.tick(0);
    let answer!: (r: Response) => void;
    h.fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await p.press();
    expect(p.line()).toBe('Connecting accounts, this can take a minute');
    expect(p.button()!.disabled).toBe(true);
    expect(p.state()).toEqual(['on locked', 'off locked', 'off locked']);
    answer(Response.json({ results: [ok(0)] }));
    await p.page.settle();
    expect(p.line()).toBe('1 of 1 accounts connected');
  });

  it('shows each outcome on its row and tries only the failed ones again', async () => {
    const p = await picker(true);
    for (const i of [0, 1, 2]) await p.tick(i);
    h.answer = [ok(0), failed(1, 'meta_error'), failed(2, 'not_tried')];
    await p.press();
    expect(sent()).toEqual([{ instagramUserIds: IDS }]);
    expect(h.reloads).toBe(1);
    expect(p.line()).toBe('1 of 3 accounts connected');
    expect(p.rows()).toEqual([['@one', 'Connected'], ['@two', 'Could not connect the Instagram account. Try again.'], [IDS[2], 'Not tried yet']]);
    expect(p.state()).toEqual(['on locked', 'on', 'on']);
    expect(p.label()).toBe('Connect 2 accounts');

    h.answer = [ok(1), failed(2, 'limit_reached')];
    await p.press();
    expect(sent()[1]).toEqual({ instagramUserIds: [IDS[1], IDS[2]] });
    expect(p.line()).toBe('2 of 3 accounts connected');
    expect(p.rows().map(([, outcome]) => outcome)).toEqual(['Connected', 'Connected', 'Your plan has no room for another Instagram account.']);
    expect(p.state()).toEqual(['on locked', 'on locked', 'off locked']);
    expect(p.button()).toBeUndefined();
  });

  it('keeps only the rows with an outcome once the sign-in is used up', async () => {
    const p = await picker(true);
    await p.tick(0);
    await p.tick(1);
    h.answer = [failed(0, 'account_in_use'), failed(1, 'instagram_token_invalid')];
    await p.press();
    expect(p.rows()).toEqual([
      ['@one', 'This Instagram account is already connected to another workspace.'], ['@two', 'This sign-in expired. Connect again.'],
    ]);
    expect(p.button()).toBeUndefined();
  });

  it('keeps the ticks and reads the accounts again when the request is refused or its answer is lost', async () => {
    const p = await picker(true);
    await p.tick(1);
    h.answer = Response.json({ error: 'state_mismatch' }, { status: 400 });
    await p.press();
    expect(h.error).toHaveBeenLastCalledWith('This sign-in expired. Connect again.');
    h.answer = new Error('offline');
    await p.press();
    expect(h.error).toHaveBeenLastCalledWith('Could not connect the Instagram account. Try again.');
    expect(h.reloads).toBe(2);
    expect(p.state()).toEqual(['off', 'on', 'off']);
  });

  it('every checkbox can be reached with the keyboard, has its account as its label and its outcome as its description', async () => {
    const p = await picker(true);
    await p.tick(0);
    h.answer = [failed(0, 'meta_error')];
    await p.press();
    const rows = p.drawn().filter((e) => e.name === 'GroupedListRow').slice(1);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const box = p.boxes()[rows.indexOf(row)];
      expect(find(elements(row.props.title), 'label')!.props.htmlFor).toBe(box.id);
      const Checkbox = find(p.drawn(), 'Checkbox')!.type as React.ComponentType<Record<string, unknown>>;
      const html = renderToStaticMarkup(<Checkbox {...box} />);
      expect(html).toMatch(/role="checkbox"/);
      expect(html).toMatch(/tabindex="0"/i);
      expect(html).toContain(`id="${box.id}"`);
    }
    expect(find(elements(rows[0].props.subtitle), 'span')!.props.id).toBe(p.boxes()[0]['aria-describedby']);
    expect(p.boxes()[1]['aria-describedby']).toBeUndefined();
  });
});

it('with the switch off connects the one chosen account with the old body, without checkboxes', async () => {
  const p = await picker();
  expect(p.boxes()).toEqual([]);
  expect(p.label()).toBe('Connect this account');
  h.answer = Response.json({ instagramAccountId: 'row-0' });
  await p.press();
  expect(sent()).toEqual([{ instagramUserId: IDS[0] }]);
  expect(h.success).toHaveBeenCalledWith('Instagram account connected');
  expect(h.reloads).toBe(1);
  expect(p.page.result()).toBeNull();
});

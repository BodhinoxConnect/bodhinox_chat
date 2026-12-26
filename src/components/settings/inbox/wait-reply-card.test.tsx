// The holding reply's card (A04, 237): hidden while the switch is off, what it sends, and a refused save keeps what was typed.
// No DOM: see src/test/hook-runner.ts and src/test/drawn.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), success: vi.fn(), error: vi.fn(), instagram: true, draft: { current: null as null | { dirty: boolean; save: () => Promise<unknown>; discard: () => void } } }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: { channels: { instagram: { enabled: h.instagram } } } }) }));
vi.mock('../settings-draft', () => ({ useSettingsDraft: (_id: string, draft: never) => { h.draft.current = draft; } }));

import { DEFAULT_WAIT_REPLY } from '@/lib/inbox/wait-reply-contract';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { WaitReplyCard, waitReplyDraft, waitReplyErrors } from './wait-reply-card';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const inbox = { timezone: 'Asia/Kolkata', working_hours: { mon: [] }, auto_assign_mode: 'off', show_agent_name: true };
const puts = () => h.authFetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

const open = async ({ extra = { wait_reply_available: true, wait_reply_suggestion: 'Suggested' } as object, stored = {}, canEdit = true, put = null as Response | null } = {}) => {
  h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PUT'
    ? put?.clone() ?? json({ settings: { ...inbox, ...DEFAULT_WAIT_REPLY, ...stored, ...JSON.parse(init.body as string) }, ...extra })
    : json({ settings: { ...inbox, ...DEFAULT_WAIT_REPLY, ...stored }, ...extra })));
  const view = mount(() => WaitReplyCard({ canEdit }));
  await view.settle();
  const drawn = () => elements(view.result());
  const by = (key: string, value: string) => drawn().find((e) => e.props[key] === value)!;
  return {
    view, drawn,
    field: (id: string) => by('id', id).props,
    type(id: string, value: string) { (by('id', id).props.onChange as (e: unknown) => void)({ target: { value } }); view.rerender(); },
    toggle(key: string, on = true) { (by('data-wait-reply', key).props.onCheckedChange as (on: boolean) => void)(on); view.rerender(); },
    switches: () => drawn().filter((e) => 'data-wait-reply' in e.props).map((e) => e.props['data-wait-reply']),
    async save() { await h.draft.current!.save(); await view.settle(); view.rerender(); },
  };
};

beforeEach(() => {
  for (const fn of [h.authFetch, h.success, h.error]) fn.mockReset();
  h.instagram = true;
  vi.stubGlobal('requestAnimationFrame', () => 0);
});

describe('the holding reply card', () => {
  it('draws nothing while the server does not offer it', async () => {
    expect((await open({ extra: {} })).view.result()).toBeNull();
    expect(h.draft.current!.dirty).toBe(false);
  });

  it('says when nothing goes out, offers a text without saving it, and never over one that is there', async () => {
    const card = await open();
    const shown = card.drawn().filter((e) => e.name === 'p').map((e) => text(e.props.children));
    expect(shown).toEqual(expect.arrayContaining(['description', 'limits']));
    expect(card.field('wait-reply-text').value).toBe('');
    const suggest = () => find(card.drawn(), 'Button');
    (suggest()!.props.onClick as () => void)();
    card.view.rerender();
    expect(card.field('wait-reply-text').value).toBe('Suggested');
    expect(suggest()).toBeUndefined();
    expect(h.draft.current!.dirty).toBe(true);
    expect(puts()).toEqual([]);
  });

  it('saves only what changed, with the hours and the time zone as stored and no key of another card', async () => {
    const card = await open();
    card.toggle('wait_reply_whatsapp_enabled');
    card.type('wait-reply-text', '  One moment  ');
    card.type('wait-reply-minutes', '15');
    await card.save();
    expect(puts()).toEqual([{ timezone: 'Asia/Kolkata', working_hours: { mon: [] }, wait_reply_whatsapp_enabled: true, wait_reply_text: 'One moment', wait_reply_minutes: 15 }]);
    expect(h.success).toHaveBeenCalled();
    expect(h.draft.current!.dirty).toBe(false);
    card.type('wait-reply-text', '');
    card.toggle('wait_reply_whatsapp_enabled', false);
    await card.save();
    expect(puts()[1]).toMatchObject({ wait_reply_whatsapp_enabled: false, wait_reply_text: null });
  });

  it('does not send a channel without text and minutes, and says what is missing only then', async () => {
    const card = await open();
    card.toggle('wait_reply_instagram_enabled');
    expect(find(card.drawn(), 'p', (p) => p.role === 'alert')).toBeUndefined();
    await card.save();
    expect(puts()).toEqual([]);
    expect(card.field('wait-reply-text-error').children).toBe('textMissing');
    expect(find(card.drawn(), 'SettingsRow')!.props.error).toBe('minutesInvalid');
  });

  it.each([['invalid_wait_reply_text', 'textInvalid'], ['a_code_of_tomorrow', null], ['wait_reply_incomplete', null]])('keeps what was typed when the server says %s', async (code, atField) => {
    const card = await open({ put: json({ code }, 400) });
    card.type('wait-reply-text', 'My words');
    await card.save();
    expect(card.field('wait-reply-text').value).toBe('My words');
    expect(h.draft.current!.dirty).toBe(true);
    if (atField) expect(card.field('wait-reply-text-error').children).toBe(atField);
    else expect(h.error).toHaveBeenCalledWith(code === 'wait_reply_incomplete' ? 'incomplete' : 'error');
  });

  it('sends the text too after another admin cleared it meanwhile', async () => {
    const card = await open({ stored: { wait_reply_text: 'My words', wait_reply_minutes: 15 } });
    card.toggle('wait_reply_whatsapp_enabled');
    const now = { ...inbox, ...DEFAULT_WAIT_REPLY, wait_reply_minutes: 15 };
    h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      const sent = init?.method === 'PUT' ? JSON.parse(init.body as string) : null;
      return sent && !sent.wait_reply_text ? json({ code: 'wait_reply_incomplete' }, 400) : json({ settings: { ...now, ...sent }, wait_reply_available: true });
    });
    await card.save();
    expect(h.error).toHaveBeenCalledWith('incomplete');
    expect(card.field('wait-reply-text').value).toBe('My words');
    await card.save();
    expect(puts()[1]).toMatchObject({ wait_reply_whatsapp_enabled: true, wait_reply_text: 'My words' });
    expect(h.draft.current!.dirty).toBe(false);
  });

  it('can be read but not changed by other members, and leaves Instagram out where it is not used', async () => {
    h.instagram = false;
    const card = await open({ canEdit: false, stored: { wait_reply_text: 'Hello' } });
    expect(card.field('wait-reply-text')).toMatchObject({ value: 'Hello', disabled: true });
    expect(card.switches()).toEqual(['wait_reply_whatsapp_enabled', 'wait_reply_sooner_when_offline', 'wait_reply_later_in_chat']);
    expect(find(card.drawn(), 'SettingsGroup')!.props.footer).toBe('readOnly');
    expect((await open({ stored: { wait_reply_instagram_enabled: true } })).switches()).toContain('wait_reply_instagram_enabled');
  });

  it('checks text and minutes as the server does', () => {
    const errors = (over: object) => waitReplyErrors({ ...waitReplyDraft(DEFAULT_WAIT_REPLY), ...over });
    expect(errors({})).toEqual({});
    expect(errors({ wait_reply_text: 'a'.repeat(301) })).toEqual({ text: 'textTooLong' });
    expect(errors({ wait_reply_text: 'Hi {{name}}' })).toEqual({ text: 'textInvalid' });
    for (const minutes of ['4', '721', '7.5']) expect(errors({ wait_reply_minutes: minutes }), minutes).toEqual({ minutes: 'minutesInvalid' });
    expect(errors({ wait_reply_minutes: '5', wait_reply_text: 'Hi', wait_reply_whatsapp_enabled: true })).toEqual({});
  });
});

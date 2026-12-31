// Scheduled messages and reminders in a chat (A04, 218 and 197): what is sent, what each member may do, and what happens when a
// save is refused or another chat opens meanwhile. No DOM: the hook and its windows are run as functions (src/test/hook-runner.ts)
// and what they drew is read (src/test/drawn.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), toast: vi.fn(), scheduled: vi.fn(), lost: vi.fn(), zone: 'UTC', auth: { user: { id: 'me' }, canEditSettings: false }, rows: [] as unknown[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { error: h.toast, success: vi.fn() } }));
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => 'a time' }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: h.zone, zoneShort: h.zone }) }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => h.auth }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import type { ScheduledReply } from '@/types';
import { elements, find, text, type Drawn } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { ReminderDialog, useFollowUps } from './follow-up-bar';
import { daysLeft, reasonKey, repeatOver, repeatProblem, scheduleChange, ScheduleDialog, scheduledActions, ScheduledRow, shownScheduled, type ScheduleForm } from './scheduled-messages';
import { QuickTimes } from './quick-times';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const writes = () => h.authFetch.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => ({ url, method: init.method, body: JSON.parse(init.body) }));
/** What a write answers; reading lists `h.rows`. */
let answer: () => Response | Promise<Response>;

const row = (over: Partial<ScheduledReply> = {}): ScheduledReply => ({
  id: 'r1', conversation_id: 'A', channel: 'whatsapp', created_by_user_id: 'me', content: 'Hello', send_at: '2030-01-07T09:00:00.000Z', status: 'pending',
  attempts: 0, message_id: null, sent_at: null, reason_code: null, created_at: new Date().toISOString(), updated_at: '', repeat: null, ...over });
const repeat = { rule: 'daily' as const, until: '2030-01-20', series_id: 's1', skipped_in_row: 0 };

beforeEach(() => {
  for (const fn of [h.authFetch, h.toast, h.scheduled, h.lost]) fn.mockReset();
  h.auth = { user: { id: 'me' }, canEditSettings: false };
  h.rows = [];
  h.zone = 'UTC';
  h.lost.mockReturnValue(true);
  answer = () => json({});
  h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method ? answer() : json({ reminders: [], scheduled_replies: h.rows })));
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('setInterval', () => 0);
  vi.stubGlobal('window', { dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

/** The composer's hook, with the open chat as something the test can change. */
function chat(options: { tools?: boolean; readOnly?: boolean; scheduleDisabled?: boolean } = {}) {
  const state = { conversationId: 'A' };
  const view = mount(() => useFollowUps({ conversationId: state.conversationId, channel: 'whatsapp', draftText: 'For A', readOnly: options.readOnly ?? false,
    scheduleDisabled: options.scheduleDisabled ?? false, onScheduled: h.scheduled, onLost: h.lost, hideReminders: true, scheduleTools: options.tools }));
  const dialog = () => elements(view.result().dialogs).find((e) => e.type === ScheduleDialog);
  return {
    view, dialog,
    go(id: string) { state.conversationId = id; view.rerender(); },
    schedule() { (elements(view.result().menuItems).find((e) => 'data-follow-up-schedule' in e.props)!.props.onClick as () => void)(); view.rerender(); },
    rows: () => elements(view.result().list).filter((e) => e.type === ScheduledRow),
    act(action: string, at = 0) { (this.rows()[at].props.onAction as (a: string) => void)(action); },
    async refresh() { await view.settle(); view.rerender(); },
  };
}
const kept = (description: string) => expect.objectContaining({ description, duration: Infinity, closeButton: true });
/** The window a chat drew, running. */
function open(dialog: Drawn) {
  const view = mount(() => ScheduleDialog(dialog.props as never));
  const drawn = () => elements(view.result());
  return {
    view, drawn,
    write(text: string) { (drawn().find((e) => 'data-schedule-message' in e.props)!.props.onChange as (e: unknown) => void)({ target: { value: text } }); view.rerender(); },
    choose(name: string, value: string, at = 0) {
      const field = drawn().filter((e) => e.name === name)[at].props;
      ((field.onChange ?? field.onValueChange) as (v: string) => void)(value);
      view.rerender();
    },
    button: () => drawn().filter((e) => e.name === 'Button').at(-1)!.props,
    save() { (this.button().onClick as () => void)(); },
    close() { (find(drawn(), 'Dialog')!.props.onOpenChange as (open: boolean) => void)(false); },
  };
}

describe('writing a scheduled message', () => {
  it('schedules what was written for the open chat, and the composer lets go of its text', async () => {
    const a = chat();
    a.schedule();
    expect(a.dialog()!.props.form).toMatchObject({ open: true, text: 'For A' });
    const form = open(a.dialog()!);
    form.write('Changed for A');
    form.save();
    await form.view.settle();
    expect(writes()).toEqual([{ url: '/api/inbox/scheduled-replies', method: 'POST', body: { conversation_id: 'A', content: 'Changed for A', send_at: expect.any(String) } }]);
    expect(h.scheduled).toHaveBeenCalledTimes(1);
    a.view.rerender();
    expect(a.dialog()!.props.form).toMatchObject({ open: false });
  });

  it('closes the window and drops its text when another chat opens', () => {
    const a = chat();
    a.schedule();
    a.go('B');
    expect(a.dialog()).toBeUndefined();
    a.go('A');
    expect(a.dialog()).toBeUndefined();
  });

  it('keeps the window and the words when it is refused, and cannot be closed while it saves', async () => {
    const a = chat({ tools: true });
    a.schedule();
    const form = open(a.dialog()!);
    form.write('Kept');
    let end!: (r: Response) => void;
    answer = () => new Promise((resolve) => { end = resolve; });
    form.save();
    form.view.rerender();
    form.close();
    a.view.rerender();
    expect(a.dialog()!.props.form).toMatchObject({ open: true });
    end(json({ error: 'a_code_of_tomorrow' }, 409));
    await form.view.settle();
    expect(h.toast).toHaveBeenCalledWith('errors.failed', undefined);
    expect(form.drawn().find((e) => 'data-schedule-message' in e.props)!.props.value).toBe('Kept');
    expect(form.button().disabled).toBe(false);
    expect(h.scheduled).not.toHaveBeenCalled();
    expect(h.lost).not.toHaveBeenCalled();
  });

  it('gives the words back to their own chat when it is refused after another chat opened', async () => {
    const a = chat({ tools: true });
    a.schedule();
    const form = open(a.dialog()!);
    form.write('Kept for A');
    answer = () => json({ error: 'repeatExists' }, 409);
    form.save();
    a.go('B');
    form.view.unmount();
    await form.view.settle();
    expect(h.lost).toHaveBeenCalledWith('Kept for A', true);
    expect(h.toast).toHaveBeenCalledWith('errors.repeatExists', undefined);
    expect(a.dialog()).toBeUndefined();
  });

  it('shows the words with the refusal when the composer cannot keep them', async () => {
    h.lost.mockReturnValue(false);
    const a = chat({ tools: true });
    a.schedule();
    const form = open(a.dialog()!);
    form.write('Kept for A');
    answer = () => json({ error: 'repeatNotPossible', reason: 'opted_out' }, 409);
    form.save();
    a.go('B');
    form.view.unmount();
    await form.view.settle();
    expect(h.toast).toHaveBeenCalledWith('errors.repeatNotPossible reason.opted_out', kept('Kept for A'));
  });

  it('shows the changed words of a message when the change is refused after another chat opened, and unchanged ones not', async () => {
    h.rows = [row()];
    for (const words of ['My change', 'Hello']) {
      const a = chat({ tools: true });
      await a.refresh();
      a.act('edit');
      a.view.rerender();
      const form = open(a.dialog()!);
      form.write(words);
      form.choose('DatePicker', '2030-01-08T09:00');
      answer = () => json({ error: 'notPending' }, 409);
      form.save();
      a.go('B');
      form.view.unmount();
      await form.view.settle();
    }
    expect(h.lost).not.toHaveBeenCalled();
    expect(h.toast.mock.calls).toEqual([['errors.notPending', kept('My change')], ['errors.notPending', undefined]]);
  });

  it('says when support has paused the replies, and reads the list again after a refusal', async () => {
    h.rows = [row()];
    const a = chat({ tools: true });
    await a.refresh();
    a.act('edit');
    a.view.rerender();
    const form = open(a.dialog()!);
    form.write('Too late');
    h.rows = [];
    answer = () => json({ error: 'workspace_manual_blocked' }, 403);
    form.save();
    await form.view.settle();
    await a.refresh();
    expect(h.toast).toHaveBeenCalledWith('errors.workspace_manual_blocked', undefined);
    expect(a.rows()).toHaveLength(0);
    expect(a.dialog()!.props.form).toMatchObject({ open: true });
  });

  it('asks for another time in the hour the clocks skip, and "today" is the day of the workspace', () => {
    h.zone = 'America/New_York';
    const a = chat({ tools: true });
    a.schedule();
    const form = open(a.dialog()!);
    form.choose('DatePicker', '2030-03-10T02:30');
    expect(form.button().disabled).toBe(true);
    expect(find(form.drawn(), 'p', (p) => p.role === 'alert')!.props.children).toBe('newTimeTitle');
    form.choose('DatePicker', '2030-03-10T03:30');
    expect(form.button().disabled).toBe(false);
    h.zone = 'Pacific/Kiritimati';
    form.view.rerender();
    expect(find(form.drawn(), 'DatePicker')!.props.today).toBe(new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10));
  });

  it('has no quick times and no repeat with the switch off', () => {
    const a = chat();
    a.schedule();
    const names = open(a.dialog()!).drawn().map((e) => e.name);
    expect(names).not.toContain('QuickTimes');
    expect(names).not.toContain('OptionSelect');
  });

  it('sends a repeat with its last day, and says why one cannot start', async () => {
    const a = chat({ tools: true });
    a.schedule();
    const form = open(a.dialog()!);
    form.choose('QuickTimes', '2030-01-07T09:00');
    form.choose('OptionSelect', 'weekly');
    // The last day chosen by itself lies before this first message.
    expect(form.button().disabled).toBe(true);
    expect(find(form.drawn(), 'p', (p) => p.role === 'alert')!.props.children).toBe('errors.repeatEndTooEarly');
    form.choose('QuickTimes', new Date(Date.now() + 3_600_000).toISOString().slice(0, 16));
    const until = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    form.choose('DatePicker', until, 1);
    answer = () => json({ error: 'repeatNotPossible', reason: 'opted_out' }, 409);
    form.save();
    await form.view.settle();
    expect(writes()[0].body.repeat).toEqual({ rule: 'weekly', until });
    expect(h.toast).toHaveBeenCalledWith('errors.repeatNotPossible', { description: 'reason.opted_out' });
  });

  it('knows a wrong repeat before the server does', () => {
    expect(repeatProblem('', '2030-01-05', '2020-01-01', '2030-01-01')).toBeNull();
    expect(repeatProblem('weekdays', '2030-01-05', '2030-01-20', '2030-01-01')).toBe('repeatWeekday'); // a Saturday
    expect(repeatProblem('daily', '2030-01-05', '2030-01-04', '2030-01-01')).toBe('repeatEndTooEarly');
    expect(repeatProblem('daily', '2030-01-05', '2030-04-01', '2030-01-01')).toBeNull();
    expect(repeatProblem('daily', '2030-01-05', '2030-04-02', '2030-01-01')).toBe('repeatTooLong');
  });

  it('sends only what was changed', () => {
    const form: ScheduleForm = { id: 1, open: true, mode: 'edit', reply: row({ repeat }), text: 'Hello', when: '2030-01-07T09:00' };
    const now = { text: 'Hello', when: '2030-01-07T09:00', sendAt: 'x', rule: 'daily', until: '2030-01-20' };
    expect(scheduleChange(form, now)).toBeNull();
    expect(scheduleChange(form, { ...now, text: 'New' })).toEqual({ content: 'New' });
    expect(scheduleChange(form, { ...now, until: '2030-01-10' })).toEqual({ repeat: { until: '2030-01-10' } });
    expect(scheduleChange(form, { ...now, when: '2030-01-08T09:00' })).toEqual({ send_at: 'x' });
  });
});

describe('the list of scheduled messages', () => {
  it('is as before with the switch off: Cancel only, and a safe text for an unknown reason', async () => {
    h.rows = [row(), row({ id: 'r2', status: 'skipped', reason_code: 'a_reason_of_tomorrow' })];
    const a = chat();
    await a.refresh();
    expect(a.rows()).toHaveLength(0);
    const drawn = elements(a.view.result().list);
    expect(drawn.filter((e) => e.name === 'Button')).toHaveLength(1);
    expect(drawn.some((e) => e.props.children === 'reason.other')).toBe(true);
    (find(drawn, 'Button')!.props.onClick as () => void)();
    await a.refresh();
    expect(writes()).toEqual([{ url: '/api/inbox/scheduled-replies/r1', method: 'PATCH', body: { status: 'cancelled' } }]);
  });

  it('lets only the maker or an admin change a message; a viewer nothing', async () => {
    h.rows = [row(), row({ id: 'r2', created_by_user_id: 'other' })];
    const actions = async (options = {}) => {
      const a = chat({ tools: true, ...options });
      await a.refresh();
      return a.rows().map((e) => e.props.actions);
    };
    expect(await actions()).toEqual([['edit', 'pause', 'duplicate', 'cancel'], ['duplicate']]);
    expect(await actions({ readOnly: true })).toEqual([[], []]);
    h.auth = { user: { id: 'me' }, canEditSettings: true };
    expect((await actions())[1]).toEqual(['edit', 'pause', 'duplicate', 'cancel']);
    expect(scheduledActions(row({ status: 'paused' }), true)).toEqual(['resume', 'edit', 'duplicate', 'cancel']);
    expect(scheduledActions(row({ status: 'skipped' }), true)).toEqual(['duplicate']);
    expect(scheduledActions(row({ status: 'unknown' }), true)).toEqual([]);
  });

  it('pauses, and asks for a new time when the old one has passed', async () => {
    h.rows = [row({ status: 'paused', send_at: '2020-01-01T09:00:00Z' })];
    const a = chat({ tools: true });
    await a.refresh();
    answer = () => json({ error: 'newTimeNeeded' }, 409);
    a.act('resume');
    await a.refresh();
    expect(h.toast).not.toHaveBeenCalled();
    expect(a.dialog()!.props.form).toMatchObject({ open: true, mode: 'resume', when: '' });
    const form = open(a.dialog()!);
    expect(form.button().disabled).toBe(true);
    form.choose('DatePicker', '2030-01-07T10:00');
    answer = () => json({});
    form.save();
    await form.view.settle();
    expect(writes().map((w) => w.body)).toEqual([{ status: 'pending' }, { status: 'pending', send_at: '2030-01-07T10:00:00.000Z' }]);
    expect(h.scheduled).not.toHaveBeenCalled();
  });

  it('counts the days left from when a single message was made, and copies one that has none left', async () => {
    const made = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    expect(daysLeft('whatsapp', row({ created_at: made(25) }))).toBeCloseTo(5, 3);
    expect(daysLeft('instagram', row({ created_at: made(5) }))).toBeCloseTo(2, 3);
    expect(daysLeft('whatsapp', row({ created_at: made(25), repeat }))).toBe(30);
    expect(daysLeft('whatsapp')).toBe(30);
    answer = () => json({ error: 'newTimeNeeded' }, 409);
    const resumed = async (days: number) => {
      h.rows = [row({ status: 'paused', created_at: made(days) })];
      const a = chat({ tools: true });
      await a.refresh();
      a.act('resume');
      await a.refresh();
      return a.dialog()!;
    };
    const late = await resumed(25);
    expect(late.props.form).toMatchObject({ mode: 'resume' });
    const drawn = open(late).drawn();
    expect(find(drawn, 'DatePicker')!.props.max).toBe(made(-5).slice(0, 10));
    expect(find(drawn, 'QuickTimes')!.props.maxDays).toBeCloseTo(5, 3);
    expect((await resumed(31)).props.form).toMatchObject({ open: true, mode: 'new', text: 'Hello', when: '' });
  });

  it.each([['Cancel', null], ['End repeat', repeat]])('says it is too late for %s and reads the list again', async (_name, ofRepeat) => {
    h.rows = [row({ repeat: ofRepeat })];
    const a = chat({ tools: true });
    await a.refresh();
    h.rows = [];
    answer = () => json({ error: 'notPending' }, 409);
    a.act('cancel');
    await a.refresh();
    expect(writes().map((w) => w.body)).toEqual([{ status: 'cancelled' }]);
    expect(h.toast).toHaveBeenCalledWith('errors.notPending', undefined);
    expect(a.rows()).toHaveLength(0);
  });

  it('offers no copy while nothing new can be scheduled', async () => {
    h.rows = [row(), row({ id: 'r2', status: 'skipped' })];
    const a = chat({ tools: true, scheduleDisabled: true });
    await a.refresh();
    expect(a.rows().map((e) => e.props.actions)).toEqual([['edit', 'pause', 'cancel'], []]);
  });

  it('says that a repeat is over once nothing of it waits', async () => {
    const skipped = row({ id: 'a', status: 'skipped', repeat });
    for (const status of ['pending', 'paused', 'sending'] as const) expect(repeatOver(skipped, [skipped, row({ status, repeat })])).toBe(false);
    expect(repeatOver(skipped, [skipped, row({ repeat: { ...repeat, series_id: 's2' } }), row()])).toBe(true);
    expect(repeatOver(row({ status: 'skipped' }), [])).toBe(false);
    h.rows = [skipped];
    const a = chat({ tools: true });
    await a.refresh();
    const line = (ended: boolean) => text(ScheduledRow({ ...(a.rows()[0].props as never as Parameters<typeof ScheduledRow>[0]), ended }));
    expect(a.rows()[0].props.ended).toBe(true);
    expect(line(true)).toContain('errors.repeatEnded');
    expect(line(true)).not.toContain('repeat.line');
    expect(line(false)).toContain('repeat.line');
  });

  it('does not ask for the new time in another chat', async () => {
    h.rows = [row({ status: 'paused' })];
    const a = chat({ tools: true });
    await a.refresh();
    let end!: (r: Response) => void;
    answer = () => new Promise((resolve) => { end = resolve; });
    a.act('resume');
    a.go('B');
    end(json({ error: 'newTimeNeeded' }, 409));
    await a.refresh();
    expect(a.dialog()).toBeUndefined();
  });

  it('duplicates with the same words and no time, and leaves the composer alone', async () => {
    h.rows = [row({ repeat })];
    const a = chat({ tools: true });
    await a.refresh();
    a.act('duplicate');
    a.view.rerender();
    expect(a.dialog()!.props.form).toMatchObject({ mode: 'new', text: 'Hello', when: '' });
    const form = open(a.dialog()!);
    form.choose('DatePicker', '2030-01-07T10:00');
    form.save();
    await form.view.settle();
    expect(writes()[0]).toMatchObject({ method: 'POST', body: { content: 'Hello', send_at: '2030-01-07T10:00:00.000Z' } });
    expect(writes()[0].body.repeat).toBeUndefined();
    expect(h.scheduled).not.toHaveBeenCalled();
  });

  it('shows only the newest message of a repeat that did not go out', () => {
    const skipped = (id: string, series_id = 's1') => row({ id, status: 'skipped', repeat: { ...repeat, series_id } });
    expect(shownScheduled([skipped('a'), skipped('b'), skipped('x', 's2'), row({ id: 'c', repeat }), row({ id: 'd', status: 'failed' })]).map((r) => r.id)).toEqual(['b', 'x', 'c', 'd']);
    expect(reasonKey('missed')).toBe('missed');
    expect(reasonKey('toString')).toBe('other');
  });
});

describe('a reminder', () => {
  const reminder = (props: Partial<Parameters<typeof ReminderDialog>[0]> = {}) => {
    const state = { conversationId: 'A', open: true, onOpenChange: vi.fn(), ...props };
    const view = mount(() => ReminderDialog(state));
    const drawn = () => elements(view.result());
    return { state, view, drawn, button: () => drawn().filter((e) => e.name === 'Button').at(-1)!.props.onClick as () => void,
      email: () => drawn().find((e) => 'data-reminder-email' in e.props), buttons: () => drawn().filter((e) => e.name === 'Button').length };
  };

  it('is as before when the server says nothing about email', async () => {
    const r = reminder();
    expect(r.email()).toBeUndefined();
    expect(r.buttons()).toBe(2);
    r.button()();
    await r.view.settle();
    expect(Object.keys(writes()[0].body).sort()).toEqual(['conversation_id', 'kind', 'remind_at']);
    expect(r.state.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('is about one message, and by email when ticked; a message has no snooze', async () => {
    const r = reminder({ messageId: 'm1', emailAvailable: true });
    expect(r.buttons()).toBe(1);
    (r.email()!.props.onCheckedChange as (on: boolean) => void)(true);
    r.view.rerender();
    r.button()();
    await r.view.settle();
    expect(writes()[0].body).toMatchObject({ conversation_id: 'A', message_id: 'm1', also_email: true, kind: 'reminder' });
  });

  it('changes the email of a reminder only when the tick changed', async () => {
    const own = { id: 'x', remind_at: '2030-01-07T09:00:00Z', note: 'call', also_email: true };
    const r = reminder({ reminder: own, emailAvailable: true });
    r.button()();
    await r.view.settle();
    expect(writes()[0]).toEqual({ url: '/api/inbox/reminders/x', method: 'PATCH', body: { remind_at: '2030-01-07T09:00:00.000Z', note: 'call' } });
    const off = reminder({ reminder: own, emailAvailable: true });
    (off.email()!.props.onCheckedChange as (on: boolean) => void)(false);
    off.view.rerender();
    off.button()();
    await off.view.settle();
    expect(writes()[1].body).toMatchObject({ also_email: false });
  });

  it('stays open with its note when refused, and a late answer does not close the window of another chat', async () => {
    const r = reminder({ messageId: 'm1' });
    (r.drawn().find((e) => e.name === 'Textarea')!.props.onChange as (e: unknown) => void)({ target: { value: 'My note' } });
    r.view.rerender();
    answer = () => json({ error: 'messageNotFound' }, 404);
    r.button()();
    await r.view.settle();
    expect(h.toast).toHaveBeenCalledWith('errors.messageNotFound');
    expect(r.state.onOpenChange).not.toHaveBeenCalled();
    expect(r.drawn().find((e) => e.name === 'Textarea')!.props.value).toBe('My note');
    let end!: (res: Response) => void;
    answer = () => new Promise((resolve) => { end = resolve; });
    r.button()();
    r.state.conversationId = 'B';
    r.view.rerender();
    end(json({}));
    await r.view.settle();
    expect(r.state.onOpenChange).not.toHaveBeenCalled();
    expect(r.drawn().find((e) => e.name === 'Textarea')!.props.value).toBe('');
  });

  it.each([['another chat is open', true], ['the window is gone', false]])('shows the note with the refusal when %s', async (_name, other) => {
    const own = { id: 'x', remind_at: '2030-01-07T09:00:00Z', note: 'call', message_id: null, also_email: false };
    answer = () => json({ error: 'notFound' }, 404);
    for (const [reminding, note] of [[null, 'My note'], [own, 'call at 5'], [own, 'call']] as const) {
      const r = reminder({ reminder: reminding });
      (r.drawn().find((e) => e.name === 'Textarea')!.props.onChange as (e: unknown) => void)({ target: { value: note } });
      r.view.rerender();
      r.button()();
      if (other) { r.state.conversationId = 'B'; r.view.rerender(); } else r.view.unmount();
      await r.view.settle();
    }
    expect(h.toast.mock.calls).toEqual([['errors.notFound', kept('My note')], ['errors.notFound', kept('call at 5')], ['errors.notFound']]);
  });

  it('asks for another time in the hour the clocks skip', () => {
    h.zone = 'America/New_York';
    const r = reminder();
    (find(r.drawn(), 'QuickTimes')!.props.onChange as (v: string) => void)('2030-03-10T02:30');
    r.view.rerender();
    expect(find(r.drawn(), 'p', (p) => p.role === 'alert')!.props.children).toBe('newTimeTitle');
    expect(r.drawn().filter((e) => e.name === 'Button').every((e) => e.props.disabled)).toBe(true);
  });
});

it('offers no quick time further ahead than the channel allows', () => {
  const tiles = (maxDays?: number) => elements(mount(() => QuickTimes({ label: 'x', value: '', onChange: () => {}, maxDays })).result()).filter((e) => e.name === 'button').length;
  expect(tiles()).toBe(4);
  expect(tiles(6)).toBe(3);
});

// The task lists on a lead (v1.3-i). Rendered statically with the Button replaced by a recorder, so its click handlers
// can be called; loading and reloading on the tasks-changed event are covered by e2e/tasks.spec.ts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

type Props = Record<string, unknown> & { children?: React.ReactNode; onClick?: () => void };
const h = vi.hoisted(() => ({ buttons: [] as Props[], forms: [] as { onSubmit?: (event: unknown) => void }[], send: vi.fn(), error: vi.fn(), changed: vi.fn(), tasks: [] as unknown[] | null }));
vi.mock('@/components/ui/button', () => ({ buttonVariants: () => '', Button: (props: Props) => { h.buttons.push(props); return <button>{props.children}</button>; } }));
vi.mock('./task-check', () => ({ TaskCheck: ({ label, onClick }: { label: string; onClick: () => void }) => { h.buttons.push({ children: label, onClick }); return <button aria-label={label} />; } }));
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => {
    const child = React.Children.toArray(children)[0] as React.ReactElement<{ onSubmit?: () => void }> | undefined;
    if (React.isValidElement(child) && child.type === 'form') h.forms.push(child.props);
    return <>{children}</>;
  };
  return { Dialog: Pass, DialogContent: Pass, DialogFooter: Pass, DialogHeader: Pass, DialogTitle: Pass };
});
vi.mock('@/components/ui/popover', () => {
  const Pass = ({ children, 'aria-label': label }: { children?: React.ReactNode; 'aria-label'?: string }) => <div aria-label={label}>{children}</div>;
  return { Popover: Pass, PopoverContent: Pass, PopoverTrigger: Pass };
});
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatDate: String }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.send }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('./use-lead-tasks', async (original) => ({
  ...(await original<typeof import('./use-lead-tasks')>()), announceTasksChanged: h.changed, useLeadTasks: () => ({ tasks: h.tasks, failed: false, reload: vi.fn() }),
}));

import { AuthContext } from '@/hooks/use-auth';
import { ChatTasksChip } from './chat-tasks-chip';
import { LeadTaskList, LeadTasks } from './lead-tasks';
import { TaskForm, type LeadTaskDto } from './task-form';
import { leadTasksUrl } from './use-lead-tasks';

const task = (over: Partial<LeadTaskDto> = {}): LeadTaskDto => ({
  id: 't1', kind: 'manual', title: 'Call <b>back</b>', note: null, status: 'open', due_at: null, remind_at: null, assigned_to: null, created_by: 'me',
  contact_id: null, contact_name: null, deal_id: null, deal_title: null, conversation_id: null, appointment_id: null, ...over,
});
const render = (node: React.ReactNode) => {
  h.buttons.length = 0;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
};
const press = (label: string) => h.buttons.find((b) => React.Children.toArray(b.children).includes(label))!.onClick!();
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sent = () => h.send.mock.calls.map(([url, init]) => [url, init?.method, init?.body ? JSON.parse(init.body) : undefined]);

beforeEach(() => { vi.clearAllMocks(); h.tasks = []; h.forms.length = 0; h.send.mockImplementation(async () => answer(200)); });

it('asks for everyone\'s open tasks of one lead', () => {
  expect(leadTasksUrl({ dealId: 'd1' })).toBe('/api/tasks?scope=all&status=open&limit=50&deal_id=d1');
  expect(leadTasksUrl({ contactId: 'p1' })).toContain('&contact_id=p1');
  expect(leadTasksUrl({ conversationId: 'c1' })).toContain('&conversation_id=c1');
});

describe('LeadTaskList', () => {
  it('shows title, kind and due day, text escaped, and opens a task or a new one', () => {
    const onEdit = vi.fn();
    const html = render(<LeadTaskList tasks={[task({ kind: 'deal_closing', due_at: '2027-03-05T00:00:00.000Z' })]} canWrite onEdit={onEdit} />);
    expect(html).toContain('Deal closing');
    expect(html).toMatch(/Mar 5|5 Mar|March 5/);
    expect(html).not.toContain('<b>back');
    expect(html).toContain('href="/tasks"');
    press('Add task');
    expect(onEdit).toHaveBeenCalledWith('new');
  });

  it('marks done through the task\'s own route, then tells every list, also after a refusal', async () => {
    render(<LeadTaskList tasks={[task()]} canWrite onEdit={() => {}} />);
    press('Mark done');
    await vi.waitFor(() => expect(h.changed).toHaveBeenCalledTimes(1));
    render(<LeadTaskList tasks={[task({ id: 't2', kind: 'rebook', appointment_id: 'a1' })]} canWrite onEdit={() => {}} />);
    h.send.mockImplementationOnce(async () => answer(404));
    press('Mark done');
    await vi.waitFor(() => expect(h.changed).toHaveBeenCalledTimes(2));
    expect(sent()).toEqual([['/api/tasks/t1', 'PATCH', { status: 'done' }], ['/api/appointments/tasks/t2', 'PATCH', { status: 'done' }]]);
    expect(h.error).toHaveBeenCalledWith('This task is no longer available.');
  });

  it('a viewer reads only, and nobody edits an appointment\'s task here', () => {
    const viewer = render(<LeadTaskList tasks={[task()]} canWrite={false} onEdit={() => {}} />);
    expect(viewer).not.toContain('<button');
    expect(viewer).toContain('Call');
    expect(render(<LeadTaskList tasks={[task({ appointment_id: 'a1' })]} canWrite onEdit={() => {}} />)).not.toContain('title="Edit task"');
  });
});

it('LeadTasks shows a placeholder, then the list or that there is none', () => {
  h.tasks = null;
  expect(render(<LeadTasks filter={{ dealId: 'd1' }} link={{}} canWrite />)).not.toContain('No open tasks');
  h.tasks = [];
  expect(render(<LeadTasks filter={{ dealId: 'd1' }} link={{}} canWrite />)).toContain('No open tasks.');
});

it('ChatTasksChip renders nothing at zero or while loading, else the count and the list', () => {
  for (const none of [null, []]) { h.tasks = none; expect(render(<ChatTasksChip conversationId="c1" canWrite />)).toBe(''); }
  h.tasks = [task(), task({ id: 't2' })];
  const html = render(<ChatTasksChip conversationId="c1" canWrite />);
  expect(html).toContain('aria-label="2 open tasks"');
  expect(html.match(/data-testid="lead-task"/g)).toHaveLength(2);
  h.tasks = Array.from({ length: 50 }, (_, i) => task({ id: `t${i}` }));
  expect(render(<ChatTasksChip conversationId="c1" canWrite />)).toContain('50+');
});

it('TaskForm sends what a new task is about, and never with an edit', async () => {
  const submit = () => h.forms.at(-1)!.onSubmit!({ preventDefault: () => {} });
  const form = (t: LeadTaskDto | null) => render(<TaskForm task={t} link={{ message_id: 'm1' }} members={[]} timeZone="UTC" onClose={() => {}} onSaved={() => {}} />);
  form(null);
  submit();
  form(task({ title: 'Call' }));
  submit();
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
  expect(sent()).toEqual([
    ['/api/tasks', 'POST', { message_id: 'm1', title: '', note: null, assigned_to: null }],
    ['/api/tasks/t1', 'PATCH', { note: null, assigned_to: null }],
  ]);
});

it('TaskForm: the title of a closing reminder is read-only, with the reason, for a member without the area Deals', async () => {
  const form = (kind: LeadTaskDto['kind'], deals: 'viewer' | null) => render(
    <AuthContext.Provider value={{ accountRole: 'agent', access: { name: 'Sales', role: 'agent', levels: { deals } } } as never}>
      <TaskForm task={task({ kind, title: 'Deal' })} members={[]} timeZone="UTC" onClose={() => {}} onSaved={() => {}} />
    </AuthContext.Provider>);
  const title = (html: string) => html.match(/<input[^>]*id="task-title"[^>]*>/)![0];
  for (const html of [form('manual', null), form('deal_closing', 'viewer')]) {
    expect(title(html)).not.toMatch(/readonly|aria-describedby/i);
    expect(html).not.toContain('task-title-hint');
  }
  const html = form('deal_closing', null);
  expect(title(html)).toMatch(/readonly/i);
  expect(title(html)).toContain('aria-describedby="task-title-hint"');
  expect(html).toMatch(/id="task-title-hint"[^>]*>This title comes from the deal/);
  h.forms.at(-1)!.onSubmit!({ preventDefault: () => {} });
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
  expect(sent()[0][2]).toEqual({ note: null, assigned_to: null });
});

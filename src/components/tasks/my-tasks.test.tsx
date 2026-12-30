// Static rendering of the task rows: effects do not run, so the list's first null state starts as h.tasks.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const h = vi.hoisted(() => ({ role: 'agent', access: null as unknown, query: '', tasks: null as unknown }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(h.query), useRouter: () => ({ push: vi.fn() }), usePathname: () => '/tasks' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'me' }, accountRole: h.role, access: h.access }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatDate: String }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    const tasks = initial === null ? h.tasks : null;
    if (tasks) h.tasks = null;
    return actual.useState(tasks ?? initial);
  };
  return { ...actual, default: { ...actual, useState }, useState };
});

// The row's menu, open: its entries are the point of these tests.
vi.mock('@/components/ui/page-header', () => ({
  MoreMenu: ({ actions }: { actions: { label: string }[] }) => <>{actions.map((a) => <button key={a.label}>{a.label}</button>)}</>,
  PageHeader: ({ primaryAction, children }: { primaryAction?: React.ReactNode; children?: React.ReactNode }) => <>{children}{primaryAction}</>,
}));

import { buttonTexts as buttons } from '@/test/html-text';
import { MyTasks } from './my-tasks';

const task = (over: Record<string, unknown>) => ({
  id: 't1', kind: 'manual', title: 'Call <b>back</b>', note: null, status: 'open', due_at: null, remind_at: null, assigned_to: null, created_by: 'me',
  contact_id: null, contact_name: null, deal_id: null, deal_title: null, conversation_id: null, appointment_id: null, ...over,
});
const render = (tasks: unknown[]) => {
  h.tasks = tasks;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><MyTasks /></NextIntlClientProvider>);
};
const rows = (html: string) => [...html.matchAll(/<li[^>]*data-testid="task-row"[\s\S]*?<\/li>/g)].map((m) => m[0]);

beforeEach(() => { h.role = 'agent'; h.access = null; h.query = ''; });

describe('MyTasks', () => {
  it('groups open tasks and links each one to what it is about, text escaped', () => {
    const html = render([task({ due_at: '2020-01-01T00:00:00.000Z', deal_id: 'd1', deal_title: 'Villa', conversation_id: 'c1', contact_id: 'p1' })]);
    expect(html).toContain('aria-label="Overdue"');
    expect(html).not.toContain('<b>back');
    expect([...rows(html)[0].matchAll(/href="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]))
      .toEqual([['/inbox?c=c1', 'Chat'], ['/pipelines?deal=d1', 'Villa'], ['/contacts?contact=p1', 'Contact']]);
  });

  it('links to the deal only for a member who can open the pipelines', () => {
    const hrefs = (deals: string | null) => {
      h.access = { name: 'Sales', role: 'agent', levels: { deals } };
      return [...rows(render([task({ deal_id: 'd1', contact_id: 'p1' })]))[0].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    };
    expect(hrefs('viewer')).toEqual(['/pipelines?deal=d1', '/contacts?contact=p1']);
    expect(hrefs(null)).toEqual(['/contacts?contact=p1']);
  });

  it('a task of an appointment has no Edit', () => {
    const [lead, appointment] = rows(render([task({}), task({ id: 't2', kind: 'rebook', appointment_id: 'a1' })])).map(buttons);
    expect(lead).toEqual(['', 'Edit task', 'Cancel task']);
    expect(appointment).toEqual([lead[0], lead[2]]);
  });

  it('a viewer reads without New task or any row action', () => {
    h.role = 'viewer';
    const html = render([task({})]);
    expect(rows(html)).toHaveLength(1);
    expect(buttons(rows(html)[0])).toEqual([]);
    expect(buttons(html)).not.toContain('Add task');
  });

  it('marks only the task a reminder link names', () => {
    h.query = 'task=t2';
    expect(rows(render([task({}), task({ id: 't2' })])).map((r) => r.includes('aria-current="true"'))).toEqual([false, true]);
  });
});

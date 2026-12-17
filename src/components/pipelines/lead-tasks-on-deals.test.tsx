// Tasks on the deal card, the deal panel and the pipeline settings (v1.3-i), static rendering with the sheet passed through.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { Deal, Pipeline } from '@/types';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ tasksOn: true, buttons: [] as Props[], /** The outermost one. */ sheet: null as Props | null, leadTasks: null as Props | null, select: null as Props | null, updates: [] as unknown[] }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ defaultCurrency: 'USD', accountId: 'a', user: { id: 'me' } }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.tasksOn ? { tasks: true } : {} }) }));
vi.mock('@/components/ui/sheet', () => {
  const Pass = ({ children }: Props) => <>{children}</>;
  return { Sheet: (props: Props) => { h.sheet ??= props; return <>{props.children}</>; }, SheetContent: Pass, SheetDescription: Pass, SheetFooter: Pass, SheetHeader: Pass, SheetTitle: Pass };
});
vi.mock('@/components/ui/button', () => ({ buttonVariants: () => '', Button: (props: Props) => { h.buttons.push(props); return <button>{props.children}</button>; } }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (props: Props) => { h.select = props; return null; } }));
vi.mock('@/components/tasks/lead-tasks', () => ({ LeadTasks: (props: Props) => { h.leadTasks = props; return <div data-testid="lead-tasks" />; } }));
vi.mock('@/lib/data/client', () => ({
  createClient: () => ({ from: (table: string) => ({
    update: (values: unknown) => { h.updates.push([table, values]); return { eq: async () => ({ error: null }) }; },
    upsert: async () => ({ error: null }),
  }) }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { DealCard } from './deal-card';
import { DealForm } from './deal-form';
import { PipelineSettings } from './pipeline-settings';

const deal = { id: 'd1', title: 'Villa', value: 1, currency: 'USD', stage_id: 's', pipeline_id: 'p', status: 'open' } as unknown as Deal;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
beforeEach(() => { Object.assign(h, { tasksOn: true, buttons: [], sheet: null, leadTasks: null, select: null, updates: [] }); });

it.each([[undefined, false], [0, false], [2, true]])('the card with %s open tasks has a badge: %s', (open_tasks, badge) => {
  const html = render(<DealCard deal={{ ...deal, open_tasks }} stage={null} onEdit={() => {}} />);
  expect(html.includes('deal-open-tasks')).toBe(badge);
  expect(html.includes('2 open tasks')).toBe(badge);
});

describe('DealForm', () => {
  const form = (d: Deal | null, onOpenChange = vi.fn(), onSaved = vi.fn()) => {
    h.leadTasks = h.sheet = null;
    render(<DealForm open onOpenChange={onOpenChange} deal={d} pipelineId="p" stages={[]} onSaved={onSaved} />);
    return { onOpenChange, onSaved, close: () => (h.sheet!.onOpenChange as (open: boolean) => void)(false) };
  };
  it('lists tasks only on an existing deal and only with the switch on', () => {
    form(deal);
    expect(h.leadTasks).toMatchObject({ filter: { dealId: 'd1' }, link: { deal_id: 'd1' }, canWrite: true });
    form(null);
    expect(h.leadTasks).toBeNull();
    h.tasksOn = false;
    form(deal);
    expect(h.leadTasks).toBeNull();
  });
  it.each([[3, 2, 1], [2, 2, 0], [null, 2, 0], [50, 60, 0], [49, 60, 1]])('closing with %s tasks listed, %i on the card, refreshes the board %i times', (count, open_tasks, times) => {
    const { onOpenChange, onSaved, close } = form({ ...deal, open_tasks });
    (h.leadTasks!.onCount as (n: number | null) => void)(count);
    expect(onSaved).not.toHaveBeenCalled();
    close();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSaved).toHaveBeenCalledTimes(times);
  });
});

describe('PipelineSettings', () => {
  const save = async (closing_reminder_days: number | null) => {
    render(<PipelineSettings open onOpenChange={() => {}} pipeline={{ id: 'p', name: 'Sales', closing_reminder_days } as Pipeline} stages={[]}
      onPipelinesChanged={() => {}} onStagesChanged={() => {}} onCreateNewPipeline={() => {}} />);
    await (h.buttons.find((b) => b.children === messages.Pipelines.settings.saveChanges)!.onClick as () => Promise<void>)();
  };
  it.each([[null, ''], [0, '0'], [7, '7'], [14, '14']])('shows and saves %s days', async (days, value) => {
    await save(days);
    expect(h.select!.value).toBe(value);
    expect((h.select!.options as { value: string }[]).map((o) => o.value)).toContain(value);
    expect(h.updates).toEqual([['pipelines', { name: 'Sales', closing_reminder_days: days }]]);
  });
  it('is hidden and not saved while the switch is off', async () => {
    h.tasksOn = false;
    await save(3);
    expect(h.select).toBeNull();
    expect(h.updates).toEqual([['pipelines', { name: 'Sales' }]]);
  });
});

// Backlog 71 on screen: the wizard's "Replies to this campaign" block, and what it sends.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ switches: [] as Props[], selects: [] as Props[], triggers: [] as Props[] }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return null; } }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return null; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass,
    DialogTrigger: (p: Props) => { h.triggers.push((p.render as React.ReactElement<Props>).props); return null; } };
});

import type { MessageTemplate } from '@/types';
import { CampaignRepliesField, repliesBody, repliesChoice, type RepliesChoice } from './campaign-replies-field';
import { Step4ScheduleSend } from './step4-schedule-send';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
const step4 = (replies?: React.ComponentProps<typeof Step4ScheduleSend>['replies']) => html(
  <Step4ScheduleSend name="Launch" onNameChange={vi.fn()} template={{ id: 't', name: 'promo', status: 'APPROVED', category: 'Marketing' } as MessageTemplate}
    audience={{ type: 'all' }} onSend={vi.fn()} variables={{}} later={false} onLaterChange={vi.fn()} scheduleAt="" onScheduleAtChange={vi.fn()}
    fromNumberId={null} onFromNumberChange={vi.fn()} sendWindow={null} onSendWindowChange={vi.fn()} onBack={vi.fn()} isProcessing={false} replies={replies} />);
const people = [{ value: 'member:u1', name: 'Asha', kind: 'member' as const }, { value: 'team:t1', name: 'Sales', kind: 'team' as const }];
const field = (value: RepliesChoice | null, onChange = vi.fn(), onQuietChange = vi.fn()) =>
  html(<CampaignRepliesField value={value} onChange={onChange} quiet={false} onQuietChange={onQuietChange} people={people} />);
const options = (select: Props) => (select.options as { value: string; label: string }[]).map((o) => o.value);

beforeEach(() => { h.switches = []; h.selects = []; h.triggers = []; });

describe('who gets the replies', () => {
  it('is not in the wizard while the server has it switched off', () => {
    expect(step4()).not.toContain('campaign-replies');
    expect(step4({ value: null, onChange: vi.fn(), quiet: false, onQuietChange: vi.fn() })).toContain('campaign-replies');
  });

  it('offers as usual, bots first and directly; only the last two ask for a member or team', () => {
    const onChange = vi.fn();
    field(null, onChange);
    expect(h.selects).toHaveLength(1);
    expect(options(h.selects[0])).toEqual(['', 'bots_first', 'direct']);
    (h.selects[0].onValueChange as (v: string) => void)('direct');
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'direct', assign: '' });
    h.selects = [];
    const out = field({ mode: 'direct', assign: 'team:t1' }, onChange);
    expect(out).toContain('directHint');
    expect(options(h.selects[1])).toEqual(['', 'member:u1', 'team:t1']);
    (h.selects[1].onValueChange as (v: string) => void)('member:u1');
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'direct', assign: 'member:u1' });
    (h.selects[0].onValueChange as (v: string) => void)('');
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(field({ mode: 'bots_first', assign: '' })).not.toContain('directHint');
  });

  it('keeps a saved person who is gone visible, so they can be changed', () => {
    field({ mode: 'direct', assign: 'member:gone' });
    expect(h.selects[1].options).toContainEqual({ value: 'member:gone', label: 'Campaigns.replies.gone' });
  });

  it('the switch keeps chats down', () => {
    const onQuiet = vi.fn();
    field(null, vi.fn(), onQuiet);
    (h.switches[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onQuiet).toHaveBeenCalledWith(true);
  });

  it('says why Send waits while nobody is chosen', () => {
    const choice = (assign: string) => step4({ value: { mode: 'direct', assign }, onChange: vi.fn(), quiet: false, onQuietChange: vi.fn() });
    expect(choice('')).toContain('id="campaign-replies-missing"');
    expect(h.triggers[0]).toMatchObject({ disabled: true, 'aria-describedby': 'campaign-replies-missing' });
    expect(choice('member:u1')).not.toContain('campaign-replies-missing');
  });

  it('sends the choice as the server takes it, and a draft brings it back', () => {
    expect(repliesBody(null)).toBeNull();
    expect(repliesBody({ mode: 'direct', assign: '' })).toBeNull();
    for (const assignTo of [{ mode: 'member' as const, user_id: 'u1' }, { mode: 'team' as const, team_id: 't1' }])
      expect(repliesBody(repliesChoice({ mode: 'bots_first', assignTo }))).toEqual({ mode: 'bots_first', assignTo });
  });
});

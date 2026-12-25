// ie-e on screen: the wizard's cap block, the campaign's spend card and the monthly limit row.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ switches: [] as Props[], triggers: [] as Props[], inputs: [] as Props[] }));
vi.mock('@/components/ui/input', () => ({ Input: (p: Props) => { h.inputs.push(p); return <input {...p} />; } }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return null; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass,
    DialogTrigger: (p: Props) => { h.triggers.push((p.render as React.ReactElement<Props>).props); return null; } };
});

import type { CampaignCostStatus, WorkspaceCost } from '@/lib/broadcasts/cost-cap-flag';
import type { MessageTemplate } from '@/types';
import { CampaignSpendCard, CampaignSpendView } from './campaign-spend';
import { CostCapDialog, RupeeInput, rupeesToMinor } from './cost-cap-dialog';
import { MonthlyCostLimit, MonthlyCostRow } from './monthly-cost-limit';
import { Step4ScheduleSend } from './step4-schedule-send';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
const workspace = (over: Partial<WorkspaceCost> = {}): WorkspaceCost => ({ monthly_cap_minor: null, month_spent_minor: 8631, month_messages: 1,
  month_unpriced: 0, rate_available: { marketing: true, utility: false, authentication: false }, ...over });
const status = (over: Partial<CampaignCostStatus> = {}): CampaignCostStatus => ({ cap_minor: null, spent_minor: 8631, messages: 1, unpriced: 0,
  hit: null, unpriced_allowed: false, monthly_cap_minor: null, month_spent_minor: 8631, ...over });
const step4 = (props: Partial<React.ComponentProps<typeof Step4ScheduleSend>>, category = 'Marketing') => html(
  <Step4ScheduleSend name="Launch" onNameChange={vi.fn()} template={{ id: 't', name: 'promo', status: 'APPROVED', category } as MessageTemplate}
    audience={{ type: 'all' }} onSend={vi.fn()} variables={{}} later={false} onLaterChange={vi.fn()} scheduleAt="" onScheduleAtChange={vi.fn()}
    fromNumberId={null} onFromNumberChange={vi.fn()} sendWindow={null} onSendWindowChange={vi.fn()} onBack={vi.fn()} isProcessing={false} {...props} />);

beforeEach(() => { h.switches = []; h.triggers = []; });

describe('the cap in the wizard', () => {
  it('is absent without the workspace figures', () => {
    expect(step4({ onCostCapChange: vi.fn() })).not.toContain('campaign-cost-cap');
  });

  it('turns on without an amount, and shows the amount and the workspace limit', () => {
    const onCostCapChange = vi.fn();
    const off = step4({ costCapInfo: workspace(), onCostCapChange });
    expect(off).toContain('Campaigns.sendControls.costCap');
    expect(off).not.toContain('costCapAmount');
    expect(off).not.toContain('costCapMonth');
    (h.switches[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onCostCapChange).toHaveBeenCalledWith({ capMinor: 0 });
    const on = step4({ costCapInfo: workspace({ monthly_cap_minor: 50_000 }), costCap: { capMinor: 50_000 }, onCostCapChange });
    expect(on).toMatch(/costCapAmount.*value="500"/);
    expect(on).toContain('costCapMonth');
  });

  it('cannot be turned on for a template without a price', () => {
    expect(step4({ costCapInfo: workspace(), costCap: { capMinor: 50_000 }, onCostCapChange: vi.fn() }, 'Utility')).toContain('costCapUnavailable');
    expect(h.switches[0]).toMatchObject({ checked: false, disabled: true });
  });
});

describe('the spend card', () => {
  it('shows nothing before (or without) an answer', () => {
    expect(html(<CampaignSpendCard broadcastId="b" refreshKey="sending:0" canSend isAdmin />)).toBe('');
    expect(html(<MonthlyCostLimit isAdmin />)).toBe('');
  });

  it('says it cannot estimate instead of showing zero', () => {
    const out = html(<CampaignSpendView cost={status({ spent_minor: null, unpriced: 4, messages: 4 })} />);
    expect(out).toContain('costCap.cannotEstimate');
    expect(out).toContain('costCap.unpriced');
    expect(out).not.toContain('₹');
  });

  it('shows the estimate and the cap, and buttons only with their handler', () => {
    const out = html(<CampaignSpendView cost={status({ cap_minor: 50_000 })} />);
    expect(out).toContain('₹86.31');
    expect(out).toContain('costCap.ofCap');
    expect(out).not.toContain('<button');
    expect(html(<CampaignSpendView cost={status()} onEdit={vi.fn()} onAllowUnpriced={vi.fn()} />)).toMatch(/sendUnpriced.*setCap/);
  });
});

describe('the monthly limit row', () => {
  const row = (cost: WorkspaceCost, isAdmin: boolean) => html(<MonthlyCostRow cost={cost} isAdmin={isAdmin} onEdit={vi.fn()} />);
  it('is hidden from agents without a limit, and never offers them a change', () => {
    expect(row(workspace(), false)).toBe('');
    const out = row(workspace({ monthly_cap_minor: 50_000 }), false);
    expect(out).toContain('costCap.monthlyRow');
    expect(out).not.toContain('<button');
  });

  it('lets admins set, change, and not set one without prices', () => {
    expect(row(workspace(), true)).toContain('costCap.setMonthly');
    expect(row(workspace({ monthly_cap_minor: 50_000 }), true)).toContain('costCap.edit');
    const none = row(workspace({ rate_available: { marketing: false, utility: false, authentication: false } }), true);
    expect(none).toContain('costCap.cannotEstimate');
    expect(none).toMatch(/<button[^>]*disabled/);
  });
});

describe('the reason Send is off', () => {
  it('says why Send is off while the cap has no valid amount', () => {
    const on = (capMinor: number) => step4({ costCapInfo: workspace(), costCap: { capMinor }, onCostCapChange: vi.fn() });
    expect(on(0)).toMatch(/<p id="campaign-cost-cap-missing" role="status"[^>]*>Campaigns.sendControls.costCapMissing/);
    expect(h.triggers.at(-1)).toMatchObject({ disabled: true, 'aria-describedby': 'campaign-cost-cap-missing' });
    expect(on(50_000)).not.toContain('costCapMissing');
    expect(h.triggers.at(-1)!['aria-describedby']).toBeUndefined();
  });
});

it('reads whole rupees within the limits as paise', () => {
  expect(rupeesToMinor('1')).toBe(100);
  expect(rupeesToMinor(' 10000000 ')).toBe(1_000_000_000);
  for (const text of ['500.00', '500.', '500.0', '500']) expect(rupeesToMinor(text)).toBe(50_000);
  for (const text of ['1,00,000', '100,000', '100000', '1,00,000.00']) expect(rupeesToMinor(text)).toBe(10_000_000);
  for (const text of ['', '0', '1.5', '500.50', '-1', '10000001', 'abc', '500 rs', '1,00', '1,0000', ',500', '5.0.0', '.00']) expect(rupeesToMinor(text)).toBeNull();
});

it('keeps the text as typed, explains a wrong amount, and keeps Save off', () => {
  const onChange = vi.fn();
  html(<RupeeInput value="" onChange={onChange} label="Cap" />);
  (h.inputs.at(-1)!.onChange as (event: unknown) => void)({ target: { value: '500.00' } });
  expect(onChange).toHaveBeenLastCalledWith('500.00');
  const input = (value: string) => html(<RupeeInput value={value} onChange={vi.fn()} label="Cap" />);
  for (const value of ['500.50', 'abc', '0']) expect(input(value)).toMatch(/aria-invalid="true".*role="alert"[^>]*>Campaigns.costCap.amountInvalid/);
  for (const value of ['', '500.00', '1,00,000']) expect(input(value)).not.toContain('amountInvalid');
  const dialog = (currentMinor: number | null) => html(<CostCapDialog title="t" description="d" currentMinor={currentMinor} removeLabel="r" onSave={vi.fn()} onClose={vi.fn()} />);
  expect(dialog(null)).toMatch(/<button[^>]* disabled=""[^>]*>Campaigns.costCap.save/);
  expect(dialog(50_000)).not.toMatch(/ disabled=""/);
});

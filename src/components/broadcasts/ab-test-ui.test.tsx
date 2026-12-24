// v1.4-l on screen: which template may be version B, the wizard's steps, the last step and the results table.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ buttons: [] as Props[], fetch: vi.fn(), confirm: vi.fn(), selects: [] as Props[], switches: [] as Props[] }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => h.confirm }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (d: string) => `at ${d}` }) }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return <i>{String(p.value)}</i>; } }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return <i>{String(p.checked)}</i>; } }));
vi.mock('@/components/ui/button', () => ({ Button: (p: Props) => { h.buttons.push(p); return <button>{p.children}</button>; } }));
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass, DialogTrigger: pass };
});
vi.mock('@/components/broadcasts/campaign-cost', () => ({ CampaignCostEstimate: () => null }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import type { MessageTemplate } from '@/types';
import type { AbResults } from '@/lib/broadcasts/ab-results';
import { toast } from 'sonner';
import type { AbHoldoutChoice } from '@/lib/broadcast-create';
import { AbHoldoutFields } from './ab-holdout-fields';
import { AbResultsCard, type AbResultsView } from './ab-results-card';
import { DEFAULT_HOLDOUT, holdoutSplit, usableHoldout, versionBRefusal, whatsappSteps } from './ab-test-ui';
import { Step4ScheduleSend } from './step4-schedule-send';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
beforeEach(() => { h.buttons = []; h.selects = []; h.switches = []; h.fetch.mockReset(); h.confirm.mockReset(); });
const card = { campaign: { id: 'c1', status: 'sending' as const }, canSend: true, onChanged: vi.fn() };

describe('version B', () => {
  const a = { status: 'APPROVED', category: 'Marketing', waba_id: 'w1' } as const;
  it('must be approved, of the same category and the same WhatsApp account', () => {
    expect(versionBRefusal(a, { ...a, category: 'MARKETING' as never })).toBeNull();
    expect(versionBRefusal(a, { ...a, waba_id: null })).toBeNull();
    expect(versionBRefusal(a, { ...a, status: 'PENDING' })).toBe('pending');
    expect(versionBRefusal({ ...a, status: 'PENDING' }, a)).toBe('pending');
    expect(versionBRefusal(a, { ...a, category: 'Utility' })).toBe('category');
    expect(versionBRefusal(a, { ...a, waba_id: 'w2' })).toBe('account');
  });
  it('adds its two steps before the last one, and none without a test', () => {
    expect(whatsappSteps(false)).toEqual(['template', 'audience', 'personalize', 'send']);
    expect(whatsappSteps(true)).toEqual(['template', 'audience', 'personalize', 'templateB', 'personalizeB', 'send']);
  });
});

describe('the last step', () => {
  const template = (id: string) => ({ id, name: `tpl_${id}`, status: 'APPROVED' }) as MessageTemplate;
  const step4 = (versionB?: React.ComponentProps<typeof Step4ScheduleSend>['versionB'], onHoldoutChange?: () => void) => html(
    <Step4ScheduleSend name="Launch" onNameChange={vi.fn()} template={template('a')} audience={{ type: 'all' }} onSend={vi.fn()}
      variables={{ '1': { type: 'static', value: 'A' } }} later={false} onLaterChange={vi.fn()} scheduleAt="" onScheduleAtChange={vi.fn()} fromNumberId={null}
      onFromNumberChange={vi.fn()} sendWindow={null} onSendWindowChange={vi.fn()} versionB={versionB} onHoldoutChange={onHoldoutChange} onBack={vi.fn()} isProcessing={false} />);
  const sendTest = async () => {
    vi.stubGlobal('localStorage', { getItem: () => '+14155550123', setItem: () => {} });
    h.fetch.mockImplementation(async () => Response.json({ results: [] }));
    return async () => {
      const button = h.buttons.find((b) => renderToStaticMarkup(<>{b.children}</>).includes('flask'))!;
      await (button.onClick as () => Promise<void>)();
      vi.unstubAllGlobals();
      return h.fetch.mock.calls.map(([url, init]) => { expect(url).toBe('/api/broadcasts/test'); return JSON.parse(init.body); });
    };
  };

  it('without a version B shows nothing new and tests one message', async () => {
    const press = await sendTest();
    const view = step4();
    expect(view).toContain('tpl_a');
    expect(view).not.toContain('abTest');
    expect(await press()).toEqual([{ templateId: 'a', phones: ['+14155550123'], variables: { '1': { type: 'static', value: 'A' } } }]);
  });

  it('offers the hold-out only with a version B', () => {
    const change = vi.fn();
    expect(step4(undefined, change)).not.toContain('abTest');
    expect(step4({ template: template('b'), variables: {}, headerMediaUrl: '', sendExtras: {} }, change)).toContain('Campaigns.abTest.holdout.title');
  });

  it('with one names both templates, says who gets what, and tests A then B with each one\'s values', async () => {
    const press = await sendTest();
    const view = step4({ template: template('b'), variables: {}, headerMediaUrl: ' https://x.example/b.png ', sendExtras: { couponCode: 'B10' } });
    for (const text of ['tpl_a', 'tpl_b', 'Campaigns.abTest.confirm']) expect(view).toContain(text);
    expect(await press()).toEqual([
      { templateId: 'a', phones: ['+14155550123'], variables: { '1': { type: 'static', value: 'A' } } },
      { templateId: 'b', phones: ['+14155550123'], variables: {}, headerMediaUrl: 'https://x.example/b.png', sendExtras: { couponCode: 'B10' } },
    ]);
  });
});

describe('the results table', () => {
  const version = (label: string, over: Partial<AbResults['versions'][number]> = {}): AbResults['versions'][number] => ({
    id: label, label, template_name: `tpl_${label}`, template_language: 'en_US', template_variables: {}, recipients: 200, sent: 160, delivered: 120, read: 80, replied: 16,
    failed: 40, clicks: null, orders: 8, revenue: [{ currency: 'INR', minor: 120000 }], ...over,
  });
  it('is absent without results (404)', () => expect(html(<AbResultsCard {...card} results={null} />)).toBe(''));
  it('shows both versions with shares, and the too-few note only when there are too few', () => {
    const view = html(<AbResultsCard {...card} results={{ few: false, versions: [version('A'), version('B', { read: 40 })] }} />);
    for (const text of ['tpl_A', 'tpl_B', '75%', '50%', '25%', 'Campaigns.abTest.orders']) expect(view).toContain(text);
    expect(view).not.toContain('Campaigns.abTest.few');
    expect(view).not.toContain('holdout');
    expect(view).not.toContain('Campaigns.abTest.clicks');
    expect(html(<AbResultsCard {...card} results={{ few: true, versions: [version('A', { clicks: 4 }), version('B')] }} />)).toMatch(/abTest\.few.*abTest\.clicks/);
  });
});

describe('holding people back', () => {
  it('splits as creation does: the share rounds down, and A gets the odd one', () => {
    expect(holdoutSplit(1001, 20)).toEqual({ a: 401, b: 400, held: 200, tooFew: false });
    expect(holdoutSplit(249, 20)).toEqual({ a: 100, b: 100, held: 49, tooFew: false });
    expect(holdoutSplit(248, 20).tooFew).toBe(true);
  });
  it('falls back to reads when a version stops tracking clicks', () => {
    const byClick = { ...DEFAULT_HOLDOUT, metric: 'click' as const };
    expect(usableHoldout(byClick, true)).toBe(byClick);
    expect(usableHoldout(byClick, false)).toEqual(DEFAULT_HOLDOUT);
    expect(usableHoldout(null, false)).toBeNull();
  });
  it('is off until switched on, then asks for the share, the measure and the wait', () => {
    const onChange = vi.fn();
    const fields = (value: AbHoldoutChoice | null, clicksTracked = false, people: number | null = 1000) =>
      html(<AbHoldoutFields value={value} onChange={onChange} clicksTracked={clicksTracked} people={people} />);
    fields(null);
    expect(h.selects).toEqual([]);
    (h.switches[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onChange).toHaveBeenLastCalledWith(DEFAULT_HOLDOUT);

    const view = fields(DEFAULT_HOLDOUT);
    expect(view).toContain('holdout.split');
    expect(view).toContain('holdout.clickNeedsLink');
    expect(view).not.toContain('holdout.tooFew');
    const [share, metric, wait] = h.selects;
    expect((metric.options as { value: string; disabled: boolean }[]).find((o) => o.value === 'click')?.disabled).toBe(true);
    (share.onValueChange as (v: string) => void)('40');
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_HOLDOUT, percent: 40 });
    (wait.onValueChange as (v: string) => void)('24');
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_HOLDOUT, waitHours: 24 });
    expect(fields(DEFAULT_HOLDOUT, true, 150)).toContain('holdout.tooFew');
    expect(fields(DEFAULT_HOLDOUT, true, null)).not.toContain('holdout.split');
  });

  const results = (over: object = {}): AbResultsView => ({ few: false, versions: [], holdout: { percent: 20, metric: 'read', wait_hours: 4, state: 'waiting',
    decide_at: new Date(Date.now() + 3_600_000).toISOString(), choice_reason: null, held: 40, winner: null, decided_by: null, result: null, ...over } });
  const show = (over: object = {}, props: object = {}) => { h.buttons = []; return html(<AbResultsCard {...card} {...props} results={results(over)} />); };
  it('says what happens in each state, with the two buttons only while a choice is possible', () => {
    const figures = { tie: true, a: { recipients: 100, delivered: 80, hits: 20 }, b: { recipients: 100, delivered: 80, hits: 20 } };
    for (const [over, props, text, buttons] of [
      [{ state: 'sampling', decide_at: null }, {}, 'sampling', 0],
      [{}, {}, 'waiting', 2],
      [{}, { canSend: false }, 'waiting', 0],
      [{ decide_at: new Date(Date.now() - 600_000).toISOString() }, {}, 'overdue', 2],
      [{}, { campaign: { id: 'c1', status: 'paused' } }, 'pausedNote', 2],
      [{ state: 'needs_choice', choice_reason: 'offer_ended' }, {}, 'reasons.offer_ended', 2],
      [{ state: 'released', winner: 'A', decided_by: 'auto', result: figures, held: 0 }, {}, 'releasedTie', 0],
      [{ state: 'released', winner: 'A', decided_by: 'auto', result: { ...figures, tie: false }, held: 0 }, {}, 'releasedAuto', 0],
      [{ state: 'released', winner: 'B', decided_by: 'manual', result: figures, held: 0 }, {}, 'releasedManual', 0],
      [{ state: 'released', winner: 'B', decided_by: 'manual', held: 0 }, {}, 'releasedManual', 0],
      [{ held: 0 }, { campaign: { id: 'c1', status: 'cancelled' } }, 'stopped', 0],
    ] as const) {
      expect(show(over, props)).toContain(`Campaigns.abTest.holdout.${text}`);
      expect(h.buttons).toHaveLength(buttons);
    }
  });
  it('sends the version after a confirmation, and reads the campaign again after a refusal too', async () => {
    const press = async () => { show(); await (h.buttons[1].onClick as () => Promise<void>)(); };
    h.confirm.mockResolvedValueOnce(false);
    await press();
    expect(h.fetch).not.toHaveBeenCalled();
    // A stray Enter must not send, so the question starts on Cancel.
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ focusCancel: true }));
    h.confirm.mockResolvedValue(true);
    h.fetch.mockResolvedValueOnce(Response.json({ released: 40 }));
    await press();
    expect(h.fetch).toHaveBeenCalledWith('/api/broadcasts/c1/ab-release', expect.objectContaining({ method: 'POST', body: '{"version":"B"}' }));
    expect(toast.success).toHaveBeenCalledOnce();
    h.fetch.mockResolvedValueOnce(Response.json({ error: 'x', code: 'already_released' }, { status: 409 }));
    await press();
    expect(toast.error).toHaveBeenLastCalledWith('Campaigns.abTest.holdout.errors.already_released');
    expect(card.onChanged).toHaveBeenCalledTimes(2);
  });
});

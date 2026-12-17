// v1.4-l on screen: which template may be version B, the wizard's steps, the last step and the results table.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ buttons: [] as Props[], fetch: vi.fn() }));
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
import { AbResultsCard } from './ab-results-card';
import { versionBRefusal, whatsappSteps } from './ab-test-ui';
import { Step4ScheduleSend } from './step4-schedule-send';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
beforeEach(() => { h.buttons = []; h.fetch.mockReset(); });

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
  const step4 = (versionB?: React.ComponentProps<typeof Step4ScheduleSend>['versionB']) => html(
    <Step4ScheduleSend name="Launch" onNameChange={vi.fn()} template={template('a')} audience={{ type: 'all' }} onSend={vi.fn()}
      variables={{ '1': { type: 'static', value: 'A' } }} later={false} onLaterChange={vi.fn()} scheduleAt="" onScheduleAtChange={vi.fn()} fromNumberId={null}
      onFromNumberChange={vi.fn()} sendWindow={null} onSendWindowChange={vi.fn()} versionB={versionB} onBack={vi.fn()} isProcessing={false} />);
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
  it('is absent without results (404)', () => expect(html(<AbResultsCard results={null} />)).toBe(''));
  it('shows both versions with shares, and the too-few note only when there are too few', () => {
    const view = html(<AbResultsCard results={{ few: false, versions: [version('A'), version('B', { read: 40 })] }} />);
    for (const text of ['tpl_A', 'tpl_B', '75%', '50%', '25%', 'Campaigns.abTest.orders']) expect(view).toContain(text);
    expect(view).not.toContain('Campaigns.abTest.few');
    expect(view).not.toContain('Campaigns.abTest.clicks');
    expect(html(<AbResultsCard results={{ few: true, versions: [version('A', { clicks: 4 }), version('B')] }} />)).toMatch(/abTest\.few.*abTest\.clicks/);
  });
});

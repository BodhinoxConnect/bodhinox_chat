// v1.3-p on screen: the wizard's failure tag card, the campaign page line and the combined report's figures.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ switches: [] as Props[], selects: [] as Props[], checks: [] as Props[], triggers: [] as Props[] }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return null; } }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return null; } }));
vi.mock('@/components/ui/checkbox', () => ({ Checkbox: (p: Props) => { h.checks.push(p); return null; } }));
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass,
    DialogTrigger: (p: Props) => { h.triggers.push((p.render as React.ReactElement<Props>).props); return null; } };
});
vi.mock('@/components/broadcasts/campaign-cost', () => ({ CampaignCostEstimate: () => null }));

import type { MessageTemplate } from '@/types';
import { buildCombined } from '@/lib/broadcasts/combined-report';
import { FailedTagNote } from './broadcast-display';
import { CombinedReportView } from './combined-report-dialog';
import { Step4ScheduleSend } from './step4-schedule-send';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
const onFailedTagChange = vi.fn();
const step4 = (failedTag: { tagId: string; onlyNotOnWhatsapp?: boolean } | null) => html(
  <Step4ScheduleSend name="Launch" onNameChange={vi.fn()} template={{ id: 't', name: 'promo', status: 'APPROVED' } as MessageTemplate}
    audience={{ type: 'all' }} onSend={vi.fn()} variables={{}} later={false} onLaterChange={vi.fn()} scheduleAt="" onScheduleAtChange={vi.fn()}
    fromNumberId={null} onFromNumberChange={vi.fn()} sendWindow={null} onSendWindowChange={vi.fn()} failedTag={failedTag}
    onFailedTagChange={onFailedTagChange} onBack={vi.fn()} isProcessing={false} />);

beforeEach(() => {
  h.switches = []; h.selects = []; h.checks = []; h.triggers = [];
  onFailedTagChange.mockReset();
  vi.stubEnv('NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('the failure tag card', () => {
  it('is absent while the build switch is off', () => {
    vi.stubEnv('NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED', '');
    expect(step4({ tagId: 'tag' })).not.toContain('failedTag');
  });

  it('turns on with no tag, warns about automations, and cannot be sent without a tag', () => {
    expect(step4(null)).not.toContain('failedTagAutomationNote');
    (h.switches.at(-1)!.onCheckedChange as (on: boolean) => void)(true);
    expect(onFailedTagChange).toHaveBeenLastCalledWith({ tagId: '' });
    expect(step4({ tagId: '' })).toContain('Campaigns.sendControls.failedTagAutomationNote');
    expect(h.triggers.at(-1)!.disabled).toBe(true);
  });

  it('reports the tag and the cannot-receive choice', () => {
    step4({ tagId: 'tag' });
    (h.selects.at(-1)!.onValueChange as (id: string) => void)('other');
    expect(onFailedTagChange).toHaveBeenLastCalledWith({ tagId: 'other' });
    (h.checks.at(-1)!.onCheckedChange as (on: boolean) => void)(true);
    expect(onFailedTagChange).toHaveBeenLastCalledWith({ tagId: 'tag', onlyNotOnWhatsapp: true });
  });
});

it('names the rule on the campaign page', () => {
  expect(html(<FailedTagNote name="Wrong number" />)).toContain('Broadcasts.detail.failedTagNote<');
  expect(html(<FailedTagNote name="Wrong number" onlyInvalid />)).toContain('Broadcasts.detail.failedTagNoteInvalidOnly<');
});

it('shows totals, shares, reasons and campaigns, or says there is nothing', () => {
  const row = { id: '1', name: 'Diwali', templateName: 'promo', recipients: 10, sent: 8, delivered: 6, read: 4, replied: 2, clicked: 1, failed: 2 };
  const view = html(<CombinedReportView report={buildCombined([row], [{ code: 131026, uncertain: false, count: 2 }], { contacts: 9, delivered: 6, failed: 1 }, true)} />);
  for (const text of ['75%', 'Diwali', 'FailureReasons.reasons.cannot_receive.title', 'Campaigns.combined.truncated']) expect(view).toContain(text);
  expect(html(<CombinedReportView report={buildCombined([], [], { contacts: 0, delivered: 0, failed: 0 }, false)} />)).toContain('Campaigns.combined.empty');
});

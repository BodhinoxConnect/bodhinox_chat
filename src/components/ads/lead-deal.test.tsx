import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => h.auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
// A window is drawn into the page only in a browser: its parts in place here.
vi.mock('@/components/ui/dialog', () => {
  const Part = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Dialog: Part, DialogContent: Part, DialogDescription: Part, DialogFooter: Part, DialogHeader: Part, DialogTitle: Part };
});

import en from '../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { LeadDealDto } from '@/lib/meta-ads/lead-deals';
import { ChatLeadsList } from './chat-leads-list';
import { addable, AddToPipelineDialog, StageChip, useLeadDeals } from './lead-deal';
import { LeadsTable } from './leads-table';

const deal = (status: LeadDealDto['status']): LeadDealDto => ({ id: 'd1', pipeline: 'Sales', stage: 'Quoted', status });
const CHOICES = {
  pipelines: [{ id: 'p1', name: 'Sales' }, { id: 'p2', name: 'Service' }],
  stages: [{ id: 's1', name: 'Fresh', pipeline_id: 'p1' }, { id: 's3', name: 'Visit', pipeline_id: 'p2' }],
};
const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en as never}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>);
const text = (node: React.ReactNode) => html(node).split(/<[^>]+>/).join('');
/** The labels in a lead's menu. */
function Menu({ on, lead }: { on: boolean; lead: Parameters<typeof addable>[0] }) {
  return <>{useLeadDeals(on, () => {}).actions(lead).map((a) => a.label).join(', ')}</>;
}
const role = (accountRole: string, deals?: string | null) => {
  h.auth = { accountRole, access: deals === undefined ? null : { name: 'Custom', role: accountRole, levels: { deals } } };
};
beforeEach(() => role('agent'));

it('names the stage, with the pipeline on hover, and says when the deal is closed', () => {
  expect(text(<StageChip deal={deal('open')} />)).toBe('Stage: Quoted');
  expect(html(<StageChip deal={deal('open')} />)).toContain('title="Sales"');
  expect(text(<StageChip deal={deal('won')} />)).toBe('Stage: Quoted · Won');
  expect(text(<StageChip deal={deal('lost')} />)).toBe('Stage: Quoted · Lost');
});

it('offers a new deal only to a contact without an open one', () => {
  expect(addable({ contactId: 'c', name: 'A', deal: null })).toBe(true);
  expect(addable({ contactId: 'c', name: 'A', deal: deal('won') })).toBe(true);
  expect(addable({ contactId: 'c', name: 'A', deal: deal('open') })).toBe(false);
  expect(addable({ contactId: null, name: 'A', deal: null })).toBe(false);
  // The server left the deal out: the switch is off, or no access to Deals.
  expect(addable({ contactId: 'c', name: 'A' })).toBe(false);
});

it('shows in the menu what the member may do', () => {
  const menu = (lead: { deal?: LeadDealDto | null }, on = true) => text(<Menu on={on} lead={{ contactId: 'c', name: 'A', ...lead }} />);
  expect(menu({ deal: null })).toBe('Add to pipeline');
  expect(menu({ deal: deal('open') })).toBe('Open in pipeline');
  expect(menu({ deal: deal('lost') })).toBe('Open in pipeline, Add to pipeline');
  expect(menu({ deal: null }, false)).toBe('');
  role('viewer');
  expect(menu({ deal: null })).toBe('');
  expect(menu({ deal: deal('open') })).toBe('Open in pipeline');
  role('agent', 'viewer');
  expect(menu({ deal: null })).toBe('');
  role('agent', null);
  expect(menu({ deal: deal('open') })).toBe('');
});

it('shows the stage filter on both lists only while the switch is on, to members with access to Deals', () => {
  const lists = (on: boolean) => [html(<LeadsTable canManage leadDeals={on} />), html(<ChatLeadsList canSegment leadDeals={on} />)];
  for (const list of lists(true)) expect(list).toContain('aria-label="Stage"');
  for (const list of lists(false)) expect(list).not.toContain('aria-label="Stage"');
  role('agent', null);
  for (const list of lists(true)) expect(list).not.toContain('aria-label="Stage"');
});

it('shows the export of people from chats only when the page gives it', () => {
  expect(text(<ChatLeadsList canSegment leadDeals />)).not.toContain('Export CSV');
  expect(text(<ChatLeadsList canSegment leadDeals onExport={async () => {}} />)).toContain('Export CSV');
  role('admin');
  expect(text(<LeadsTable canManage source="chats" leadDeals />)).toContain('Export CSV');
  expect(text(<LeadsTable canManage source="chats" />)).not.toContain('Export CSV');
  expect(text(<LeadsTable canManage={false} source="chats" leadDeals />)).not.toContain('Export CSV');
});

it('asks for the pipeline, the stage and the member, each with its label', () => {
  const window = html(<AddToPipelineDialog lead={{ contactId: 'c', name: 'Bina' }} choices={CHOICES} onReload={() => {}} onDeal={() => {}} onClose={() => {}} />);
  for (const [id, label] of [['pipeline', 'Pipeline'], ['stage', 'Stage'], ['owner', 'Assigned to']]) {
    expect(window).toMatch(new RegExp(`for="lead-deal-${id}"[^>]*>${label}<`));
    expect(window).toContain(`id="lead-deal-${id}"`);
  }
  expect(window).toContain('Bina');
  // One pipeline is no choice; none at all cannot be added to.
  expect(html(<AddToPipelineDialog lead={{ contactId: 'c', name: 'B' }} choices={{ pipelines: CHOICES.pipelines.slice(0, 1), stages: CHOICES.stages }}
    onReload={() => {}} onDeal={() => {}} onClose={() => {}} />)).not.toContain('lead-deal-pipeline');
  const none = html(<AddToPipelineDialog lead={{ contactId: 'c', name: 'B' }} choices={{ pipelines: [], stages: [] }} onReload={() => {}} onDeal={() => {}} onClose={() => {}} />);
  expect(none).toContain('No pipeline yet');
  expect(none).toMatch(/disabled=""[^>]*>Add to pipeline/);
  // Still loading, or not readable: never "No pipeline yet".
  for (const [choices, shows] of [[null, 'role="status"'], ['failed', 'role="alert"']] as const) {
    const window = html(<AddToPipelineDialog lead={{ contactId: 'c', name: 'B' }} choices={choices} onReload={() => {}} onDeal={() => {}} onClose={() => {}} />);
    expect(window).toContain(shows);
    expect(window).not.toContain('No pipeline yet');
    expect(window).toMatch(/disabled=""[^>]*>Add to pipeline/);
  }
});

it.each(['bn', 'es', 'gu', 'hi', 'kn', 'ko', 'ml', 'mr', 'pa', 'pt', 'ta', 'te'])('has every text in %s', (locale) => {
  const words = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')).Ads.leads.pipeline as Record<string, string>;
  expect(Object.keys(words)).toEqual(Object.keys(en.Ads.leads.pipeline));
  for (const [key, word] of Object.entries(words)) expect(word && word !== (en.Ads.leads.pipeline as Record<string, string>)[key]).toBe(true);
});

// v1.5-k: the health page's states, words and links, the wait after "Check again", and the entry points. No DOM here.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channels: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/automation', useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { DropdownMenu: Pass, DropdownMenuContent: Pass, DropdownMenuItem: Pass, DropdownMenuLabel: Pass, DropdownMenuSeparator: Pass, DropdownMenuTrigger: Pass,
    DropdownMenuSub: Pass, DropdownMenuSubContent: Pass, DropdownMenuSubTrigger: Pass, DropdownMenuGroup: Pass };
});
vi.mock('@/components/flows/flow-editor-state', () => ({ useFlowEditor: () => ({
  flow: { id: '11111111-1111-4111-8111-111111111111', execution_count: 0 }, dirty: false, section: 'whatsapp', conflict: false, saveStatus: { kind: 'idle' }, reveal: null,
  state: { name: 'Order help', status: 'active', trigger_type: 'keyword', trigger_config: {}, extra_triggers: [], nodes: [] },
  history: { canUndo: false, canRedo: false, undo: () => {}, redo: () => {} }, setState: () => {}, save: () => {}, flush: async () => true,
}) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.channels }) }));

import { EditorHeader } from '@/components/flows/header';
import { FIX_KEYS, HEALTH_RULES, ITEM_KINDS, SEVERITIES, type HealthFinding, type HealthRun } from '@/lib/automations/doctor/types';
import ar from '../../../../messages/ar.json';
import en from '../../../../messages/en.json';
import es from '../../../../messages/es.json';
import hi from '../../../../messages/hi.json';
import ko from '../../../../messages/ko.json';
import pt from '../../../../messages/pt.json';
import { findingHref } from './finding-text';
import { HealthLink } from './health-link';
import { HealthFindings, type HealthState } from './health-panel';
import { WhyFailingButton } from './why-failing-sheet';
import { MAX_WAIT_MS, POLL_MS, waitForScan } from './wait-for-scan';

const ID = '11111111-1111-4111-8111-111111111111';
const finding = (over: Partial<HealthFinding> = {}): HealthFinding => ({
  id: 'a'.repeat(16), rule: 'flow_step_failing', severity: 'critical', fix: 'open_runs', item: { kind: 'flow', id: ID, name: 'Order help', channel: 'whatsapp' },
  step: { key: 'ask', type: 'send_message' }, reason: 'send_failed', facts: { failed: 3, started: 20 }, ...over,
});
const run = (over: Partial<HealthRun> = {}): HealthRun => ({ id: ID, scanned_at: '2027-03-01T00:00:00.000Z', findings: [finding()], truncated: false, failed_signals: [], explanations: {}, ...over });
const state = (over: Partial<HealthState> = {}): HealthState => ({ run: run(), can_scan: true, ai: { ok: true, reason: null }, ...over });
const inEnglish = (node: React.ReactNode, messages: unknown = en, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages as never} timeZone="UTC">{node}</NextIntlClientProvider>);
const show = (value: HealthState, item?: { kind: 'flow'; id: string }) => inEnglish(<HealthFindings state={value} item={item} explaining={false} onExplain={() => {}} />);
const T = en.AutomationHealth;

describe('HealthFindings', () => {
  it('shows a finding with its item, step, reason and link', () => {
    const html = show(state());
    for (const text of [T.severity.critical, T.rules.flow_step_failing.title, 'Order help', '3 runs failed. Runs started: 20.', en.Flows.builder.nodes.send_message.label, 'Reason code: send_failed', T.fix.open_runs])
      expect(html).toContain(text.replace(/'/g, '&#x27;'));
    expect(html).toContain(`href="/flows/${ID}/runs?status=failed"`);
  });

  it('says when it last failed, and why a sequence cannot use a template that exists', () => {
    expect(show(state())).not.toContain('Last failure');
    expect(show(state({ run: run({ findings: [finding({ last_at: '2027-02-27T09:00:00.000Z' })] }) }))).toMatch(/Last failure: [^<]*27/);
    const template = (rule: HealthFinding['rule'], reason: string | null) => show(state({ run: run({ findings: [finding({ rule, reason, label: 'promo', facts: {}, item: { kind: 'sequence', id: ID, name: 'Care', channel: 'whatsapp' } })] }) }));
    expect(template('template_missing', 'other_language')).toContain('not in the language this sequence asks for');
    expect(template('template_unsendable', 'not_approved')).toContain('is not approved yet');
    expect(template('template_missing', null)).toContain('no template named');
    expect(template('template_unsendable', 'paused')).toContain('WhatsApp blocked the template');
  });

  it('tells nothing found from not checked, checks that could not run, and a shortened list', () => {
    expect(show(state({ run: run({ findings: [] }) }))).toContain(T.empty.title);
    expect(show(state({ run: null }))).toContain(T.notChecked.title);
    const partial = show(state({ run: run({ failed_signals: ['stuck', 'templates'], truncated: true }) }));
    expect(partial).toContain('Missing: stuck runs, templates.');
    expect(partial).toContain(T.truncated);
  });

  it('shows only the findings of the item it is opened for, also as the other side of a clash', () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const rows = run({ findings: [finding(), finding({ id: 'b'.repeat(16), rule: 'keyword_clash', reason: 'flow_first', fix: 'change_keyword', facts: { keywords: 2 }, item: { kind: 'flow', id: other, name: 'Newer', channel: null }, related: [{ kind: 'flow', id: ID, name: 'Order help' }] }) ] });
    expect(show(state({ run: rows }), { kind: 'flow', id: ID }).match(/data-testid="health-finding"/g)).toHaveLength(2);
    const newer = show(state({ run: rows }), { kind: 'flow', id: other });
    expect(newer.match(/data-testid="health-finding"/g)).toHaveLength(1);
    expect(newer).toContain('2 keywords also start an older flow.');
    expect(show(state(), { kind: 'flow', id: other })).toContain(T.empty.itemTitle);
  });

  it('offers Explain only when the AI can answer and something is left to explain', () => {
    const html = (reason: string | null, over: Partial<HealthState> = {}) => show(state({ ai: { ok: reason === null, reason }, ...over }));
    expect(html(null)).toContain(T.ai.explain);
    for (const reason of ['feature_off', 'not_configured', 'quota', 'no_permission', 'deployment_off']) expect(html(reason)).not.toContain(T.ai.explain);
    expect(html('feature_off')).toContain('href="/settings?tab=ai"');
    expect(html('not_configured')).toContain('href="/settings?tab=ai-setup"');
    expect(html('no_permission')).not.toContain('/settings?tab=ai');
    expect(html(null, { can_scan: false })).not.toContain(T.ai.explain);
    const explained = html(null, { run: run({ explanations: { ['a'.repeat(16)]: { why: 'The number was offline.', next: '<b>Reconnect</b>' } } }) });
    expect(explained).not.toContain(T.ai.explain);
    expect(explained).toContain('The number was offline.');
    expect(explained).toContain('&lt;b&gt;Reconnect&lt;/b&gt;');
    expect(explained).toContain(T.rules.flow_step_failing.title);
  });

  it('has words for every rule, severity, fix and item in every language', () => {
    for (const [locale, messages] of Object.entries({ en, es, hi, ko, pt })) {
      const errors: unknown[] = [];
      const facts = { failed: 1, started: 2, stuck: 3, percent: 50, timed_out: 4, entered: 8, problems: 1, keywords: 2, events: 5 };
      const findings = [...HEALTH_RULES.map((rule) => ({ rule, reason: null })), ...['flow_first', 'flow_blocks_rule', 'both_run'].map((reason) => ({ rule: 'keyword_clash' as const, reason })),
        { rule: 'template_missing' as const, reason: 'other_language' }, { rule: 'template_unsendable' as const, reason: 'not_approved' }]
        .map((over, n) => finding({ ...over, id: String(n).padStart(16, '0'), label: 'promo', facts, last_at: '2027-02-27T09:00:00.000Z' }));
      const html = renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messages as never} timeZone="UTC" onError={(error) => errors.push(error)}>
        <HealthFindings state={state({ run: run({ findings }) })} explaining={false} onExplain={() => {}} /></NextIntlClientProvider>);
      expect(html.match(/data-testid="health-finding"/g)).toHaveLength(findings.length);
      expect(html).not.toContain('AutomationHealth.');
      expect(errors).toEqual([]);
      const words = messages.AutomationHealth;
      expect(Object.keys(words.fix).sort()).toEqual([...FIX_KEYS].sort());
      expect(Object.keys(words.kinds).sort()).toEqual([...ITEM_KINDS].sort());
      expect(Object.keys(words.severity).sort()).toEqual([...SEVERITIES].sort());
    }
    // Arabic shows English here by design (src/lib/i18n/fallback.ts).
    expect(ar).not.toHaveProperty('AutomationHealth');
  });
});

it('links each fix to where it is done', () => {
  const href = (fix: HealthFinding['fix'], over: Partial<HealthFinding> = {}) => findingHref(finding({ fix, ...over }));
  const rule = { kind: 'automation' as const, id: ID, name: 'R', channel: 'instagram' as const };
  expect(href('open_runs')).toBe(`/flows/${ID}/runs?status=failed`);
  expect(href('open_runs', { rule: 'flow_runs_stuck' })).toBe(`/flows/${ID}/runs`);
  expect(href('open_runs', { rule: 'rule_step_failing', item: rule })).toBe(`/instagram/automations/${ID}/logs?status=failed`);
  expect(href('open_step')).toBe(`/whatsapp/flows/${ID}`);
  expect(href('open_step', { item: { kind: 'flow', id: ID, name: null, channel: null } })).toBe(`/whatsapp/flows/${ID}`);
  expect(href('open_step', { item: rule })).toBe(`/instagram/automations/${ID}/edit`);
  expect(href('change_keyword', { item: rule })).toBe(`/instagram/automations/${ID}/edit`);
  expect(href('open_item', { item: { kind: 'sequence', id: ID, name: 'S', channel: 'whatsapp' } })).toBe(`/whatsapp/sequences/${ID}`);
  expect(href('open_templates')).toBe('/templates');
  expect(href('reconnect_number')).toBe('/settings?tab=whatsapp');
  expect(href('reconnect_instagram')).toBe('/settings?tab=instagram');
  expect(href('open_ai_settings')).toBe('/agents');
  expect(href('add_knowledge')).toBe('/agents');
  expect(href('open_billing')).toBe('/settings?tab=plan');
});

describe('waitForScan', () => {
  const sleep = async () => {};
  it('ends when a newer result is there', async () => {
    const newer = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await waitForScan({ newer, live: () => true, sleep })).toBe('done');
    expect(newer).toHaveBeenCalledTimes(2);
  });
  it('gives up after 60 seconds', async () => {
    const newer = vi.fn().mockResolvedValue(false);
    expect(await waitForScan({ newer, live: () => true, sleep })).toBe('late');
    expect(newer).toHaveBeenCalledTimes(MAX_WAIT_MS / POLL_MS);
  });
  it('stops looking once the panel is gone', async () => {
    let live = true;
    const newer = vi.fn(async () => { live = false; return false; });
    expect(await waitForScan({ newer, live: () => live, sleep })).toBe('stopped');
    expect(newer).toHaveBeenCalledTimes(1);
  });
});

it('shows the Health button only while the switch is on', () => {
  const link = (channels: Record<string, unknown> | null) => { h.channels = channels; return inEnglish(<HealthLink />); };
  expect(link({ enabled: ['whatsapp'], channels: {}, automationHealth: true })).toContain('href="/automation/health"');
  expect(link({ enabled: ['whatsapp'], channels: {} })).toBe('');
  expect(link(null)).toBe('');
});

it('offers "Why is this failing?" in both editors only while the switch is on', () => {
  for (const node of [<EditorHeader key="flow" />, <WhyFailingButton key="rule" ruleId={ID} />]) {
    h.channels = { enabled: ['whatsapp'], channels: {}, automationHealth: true };
    expect(inEnglish(node)).toContain(T.whyFailing);
    h.channels = { enabled: ['whatsapp'], channels: {} };
    expect(inEnglish(node)).not.toContain(T.whyFailing);
  }
});

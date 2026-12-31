import { describe, expect, it } from 'vitest';

import {
  aiSkips, channelOfScope, dropOff, findingsHash, finishList, flowFailures, instagramProblems, isStuck, keywordClashes, numberProblems, publishChecks,
  ruleFailures, sequenceFailures, stuckFlowRuns, stuckRuleRuns, templateProblems, type KeywordItem,
} from './rules';
import type { HealthFinding } from './types';

const flow = { id: 'f1', name: 'Welcome', channel: 'whatsapp' as const };
const NOW = new Date('2027-03-01T12:00:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

describe('failures', () => {
  const failing = (count: number, started: number) =>
    flowFailures([{ flow, nodeKey: 'n1', nodeType: 'send_message', reason: 'send_failed', count, started }])[0]?.severity ?? null;

  it('needs 3, and is critical from 10 or from a quarter of the runs', () => {
    expect(failing(2, 2)).toBeNull();
    expect(failing(3, 13)).toBe('warning');
    expect(failing(3, 12)).toBe('critical');
    expect(failing(9, 1000)).toBe('warning');
    expect(failing(10, 1000)).toBe('critical');
    // Runs that started before the window: no share can be worked out.
    expect(failing(3, 0)).toBe('warning');
  });

  it('keeps codes only and adds up what folds to "other"', () => {
    const free = (reason: string) => ({ flow, nodeKey: 'n1', nodeType: 'send_message', reason, count: 2, started: 100 });
    const [found, ...rest] = flowFailures([free('No address for +14155550100'), free('Asha said hello')]);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ rule: 'flow_step_failing', reason: 'other', facts: { failed: 4, started: 100 }, fix: 'open_runs' });
    expect(JSON.stringify(found)).not.toMatch(/4155550100|Asha/);
    expect(flowFailures([{ ...free('x'), count: 3, nodeKey: 'a key with spaces' }])[0].step).toEqual({ key: null, type: 'send_message' });
  });

  it('keeps the newest failure time, also when rows fold together', () => {
    const at = (lastAt?: Date) => ({ flow, nodeKey: 'n1', nodeType: 'send_message', reason: 'free text', count: 2, started: 100, lastAt });
    expect(flowFailures([at(ago(5)), at(ago(2)), at()])[0].last_at).toBe(ago(2).toISOString());
    expect(flowFailures([{ ...at(), count: 3 }])[0]).not.toHaveProperty('last_at');
  });

  it('reports rules and sequences the same way', () => {
    const rule = { id: 'r1', name: 'Rule', channel: 'instagram' as const };
    expect(ruleFailures([{ rule, stepType: 'send_message', count: 2, started: 2 }])).toEqual([]);
    expect(ruleFailures([{ rule, stepType: null, count: 3, started: 100 }])[0]).toMatchObject({ rule: 'rule_step_failing', severity: 'warning', step: { key: null, type: null } });
    expect(sequenceFailures([{ sequence: rule, reason: 'provider_rejected', count: 2 }])).toEqual([]);
    expect(sequenceFailures([{ sequence: rule, reason: 'provider_rejected', count: 10 }])[0]).toMatchObject({ severity: 'critical', facts: { failed: 10 } });
  });

  it('gives the same id on every scan, and another id for another step', () => {
    const of = (nodeKey: string, count: number) => flowFailures([{ flow, nodeKey, nodeType: 'send_message', reason: 'x', count, started: 50 }])[0].id;
    expect(of('n1', 3)).toMatch(/^[0-9a-f]{16}$/);
    expect(of('n1', 3)).toBe(of('n1', 40));
    expect(of('n1', 3)).not.toBe(of('n2', 3));
  });
});

describe('stuck runs', () => {
  const run = (over: Partial<Parameters<typeof isStuck>[0]>) => ({ policy: { on_timeout_hours: 24 }, lastAdvancedAt: ago(0), delayUntil: null, waitUntil: null, ...over });

  it('uses the version’s own time-out plus 6 hours', () => {
    expect(isStuck(run({ lastAdvancedAt: ago(30) }), NOW)).toBe(false);
    expect(isStuck(run({ lastAdvancedAt: ago(30.1) }), NOW)).toBe(true);
    expect(isStuck(run({ lastAdvancedAt: ago(30.1), policy: { on_timeout_hours: 48 } }), NOW)).toBe(false);
  });

  it('respects a timed wait and a payment wait that are not over', () => {
    expect(isStuck(run({ lastAdvancedAt: ago(300), delayUntil: ago(-1) }), NOW)).toBe(false);
    expect(isStuck(run({ lastAdvancedAt: ago(300), delayUntil: ago(1) }), NOW)).toBe(false);
    expect(isStuck(run({ lastAdvancedAt: ago(300), delayUntil: ago(1.1) }), NOW)).toBe(true);
    expect(isStuck(run({ lastAdvancedAt: ago(300), waitUntil: ago(-1) }), NOW)).toBe(false);
  });

  it('counts per flow and is critical from 10', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ flow, ...run({ lastAdvancedAt: ago(300) }) }));
    expect(stuckFlowRuns(rows(9), NOW)).toMatchObject([{ severity: 'warning', facts: { stuck: 9 } }]);
    expect(stuckFlowRuns(rows(10), NOW)[0].severity).toBe('critical');
    expect(stuckFlowRuns([{ flow, ...run({}) }], NOW)).toEqual([]);
    expect(stuckRuleRuns([{ rule: flow, count: 1 }, { rule: flow, count: 0 }])).toHaveLength(1);
  });
});

it('reports drop-off from 10 runs and 40%, as a warning from 70%', () => {
  const at = (timedOut: number, entered: number) => dropOff([{ flow, nodeKey: 'n1', nodeType: 'collect_input', timedOut, entered }])[0] ?? null;
  expect(at(9, 9)).toBeNull();
  expect(at(39, 100)).toBeNull();
  expect(at(40, 100)).toMatchObject({ severity: 'info', facts: { timed_out: 40, entered: 100, percent: 40 } });
  expect(at(69, 100)?.severity).toBe('info');
  expect(at(70, 100)?.severity).toBe('warning');
  // Events already cleaned up: never more than everyone, and no division by zero.
  expect(at(10, 0)?.facts).toEqual({ timed_out: 10, entered: 10, percent: 100 });
});

it('reports publish checks once per item, and links to the item when no step is known', () => {
  expect(publishChecks([{ kind: 'flow', ref: flow, problems: 0, nodeKey: null, stepType: null }])).toEqual([]);
  expect(publishChecks([{ kind: 'flow', ref: flow, problems: 2, nodeKey: 'n1', stepType: 'send_message' }])[0])
    .toMatchObject({ severity: 'critical', fix: 'open_step', facts: { problems: 2 }, step: { key: 'n1', type: 'send_message' } });
  expect(publishChecks([{ kind: 'automation', ref: flow, problems: 1, nodeKey: null, stepType: null }])[0]).toMatchObject({ fix: 'open_item' });
});

describe('keyword clashes', () => {
  let n = 0;
  const entry = (id: string, over: Partial<KeywordItem> & { words?: string[]; match?: string } = {}): KeywordItem => {
    const { words = ['price'], match = 'contains', ...rest } = over;
    return {
      kind: 'flow', id, name: id, scope: 'whatsapp', numberId: null, createdAt: new Date(2027, 0, 1, 0, n++),
      triggers: [{ match_type: match, keywords: words }], ...rest,
    };
  };
  const summary = (items: KeywordItem[]) => keywordClashes(items).map((f) => [f.item.id, f.reason, f.severity, f.facts.keywords, f.related?.map((r) => r.id)]);

  it('flags the newer flow, the rule under a flow, and the newer rule', () => {
    const old = entry('old'), young = entry('young');
    expect(summary([young, old])).toEqual([['young', 'flow_first', 'warning', 1, ['old']]]);
    const rule = entry('rule', { kind: 'automation' }), later = entry('later');
    expect(summary([rule, later])).toEqual([['rule', 'flow_blocks_rule', 'warning', 1, ['later']]]);
    expect(summary([later, entry('rule2', { kind: 'automation' })])).toEqual([['rule2', 'flow_blocks_rule', 'warning', 1, ['later']]]);
    expect(summary([rule, entry('rule3', { kind: 'automation' })])).toEqual([['rule3', 'both_run', 'info', 1, ['rule']]]);
  });

  it('[v2.3-g] sets Messenger flows against Messenger flows only, whatever number they carry, and gives them no section', () => {
    const page = (id: string, numberId: string | null = null) => entry(id, { scope: 'messenger', numberId });
    for (const scope of ['whatsapp', 'instagram', 'any', 'webchat']) expect(summary([page('a'), entry('b', { scope })]), scope).toEqual([]);
    expect(summary([page('a', 'n1'), page('b', 'n2')])).toEqual([['b', 'flow_first', 'warning', 1, ['a']]]);
    expect(keywordClashes([page('a'), page('b')])[0].item.channel).toBeNull();
    expect(['messenger', 'webchat', 'any', 'instagram', 'whatsapp', null].map(channelOfScope)).toEqual([null, null, null, 'instagram', 'whatsapp', 'whatsapp']);
  });

  it('compares channels and numbers', () => {
    expect(summary([entry('a'), entry('b', { scope: 'instagram' })])).toEqual([]);
    expect(summary([entry('a'), entry('b', { scope: 'any' })])).toHaveLength(1);
    expect(summary([entry('a', { numberId: 'n1' }), entry('b', { numberId: 'n2' })])).toEqual([]);
    expect(summary([entry('a', { numberId: 'n1' }), entry('b')])).toHaveLength(1);
    expect(summary([entry('a', { numberId: 'n1' }), entry('b', { numberId: 'n1' })])).toHaveLength(1);
    // A number narrows WhatsApp chats only: both still answer on Instagram.
    expect(summary([entry('a', { numberId: 'n1', scope: 'any' }), entry('b', { numberId: 'n2', scope: 'any' })])).toHaveLength(1);
  });

  it('ignores case and spacing, skips what cannot be compared, and never stores the keyword', () => {
    expect(summary([entry('a', { words: [' Price ', 'café'] }), entry('b', { words: ['price', 'café', 'other'] })])).toEqual([['b', 'flow_first', 'warning', 2, ['a']]]);
    for (const match of ['intent', 'regex', 'not_contains']) expect(summary([entry('a'), entry('b', { match })])).toEqual([]);
    expect(JSON.stringify(keywordClashes([entry('a', { words: ['secretword'] }), entry('b', { words: ['secretword'] })]))).not.toContain('secretword');
    expect(summary([entry('a', { triggers: [{ keywords: 'price' }, {}] }), entry('b')])).toEqual([]);
  });

  it('keeps two case-sensitive spellings apart', () => {
    const exact = (id: string, word: string, caseSensitive = true) => entry(id, { triggers: [{ match_type: 'exact', keywords: [word], case_sensitive: caseSensitive }] });
    expect(summary([exact('a', 'VIP'), exact('b', 'vip')])).toEqual([]);
    expect(summary([exact('a', 'VIP'), exact('b', 'VIP')])).toHaveLength(1);
    // One side that ignores case still answers both.
    expect(summary([exact('a', 'VIP'), exact('b', 'vip', false)])).toHaveLength(1);
    const both = entry('b', { triggers: [{ keywords: ['vip'], case_sensitive: true }, { keywords: ['Vip'] }] });
    expect(summary([exact('a', 'VIP'), both])).toHaveLength(1);
  });

  it('names at most three others', () => {
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => entry(id));
    expect(keywordClashes(items).find((f) => f.item.id === 'e')?.related).toHaveLength(3);
  });
});

it('reports templates Meta blocked and names nobody has', () => {
  const use = (known: boolean, status: string | null) => templateProblems([{ kind: 'flow', ref: flow, nodeKey: 'n1', stepType: 'send_template', template: 'promo', known, status }])[0] ?? null;
  expect(use(true, 'APPROVED')).toBeNull();
  expect(use(true, null)).toBeNull();
  for (const status of ['PAUSED', 'disabled', 'Rejected']) expect(use(true, status)).toMatchObject({ rule: 'template_unsendable', reason: status.toLowerCase(), label: 'promo' });
  expect(use(false, null)).toMatchObject({ rule: 'template_missing', severity: 'critical', label: 'promo', fix: 'open_templates' });
});

it('holds a sequence to the exact, approved copy', () => {
  const use = (known: boolean, status: string | null) => templateProblems([{ kind: 'sequence', ref: flow, nodeKey: null, stepType: null, template: 'promo', known, status }])[0] ?? null;
  expect(use(true, 'approved')).toBeNull();
  for (const status of ['PENDING', '']) expect(use(true, status)).toMatchObject({ rule: 'template_unsendable', reason: 'not_approved' });
  expect(use(true, 'PAUSED')).toMatchObject({ rule: 'template_unsendable', reason: 'paused' });
  expect(use(true, null)).toMatchObject({ rule: 'template_missing', reason: 'other_language' });
  expect(use(false, null)).toMatchObject({ rule: 'template_missing', reason: null });
});

it('reports numbers and Instagram accounts, never a phone number as a name', () => {
  const row = { id: 'w1', displayName: 'Shop', status: 'connected', tokenRefused: false, issue: null };
  expect(numberProblems([row])).toEqual([]);
  expect(numberProblems([{ ...row, status: 'disconnected' }])[0]).toMatchObject({ rule: 'number_disconnected', reason: 'disconnected', item: { name: 'Shop' } });
  expect(numberProblems([{ ...row, tokenRefused: true, displayName: '+1 415-555-0100' }])[0]).toMatchObject({ reason: 'token', item: { name: null } });
  expect(numberProblems([{ ...row, issue: 'ACCOUNT_RESTRICTION' }])[0]).toMatchObject({ rule: 'number_problem', reason: 'account_restriction' });
  expect(instagramProblems([{ id: 'i1', username: 'shop', status: 'token_invalid' }])[0]).toMatchObject({ fix: 'reconnect_instagram', item: { name: 'shop' } });
});

it('reports only the AI reasons someone can act on', () => {
  expect(aiSkips([{ reason: 'some_new_code', count: 500 }, { reason: 'toString', count: 500 }, { reason: 'ai_off', count: 500 }])).toEqual([]);
  expect(aiSkips([{ reason: 'plan_ai_limit', count: 2 }])).toEqual([]);
  expect(aiSkips([{ reason: 'plan_ai_limit', count: 3 }])[0]).toMatchObject({ severity: 'critical', fix: 'open_billing', facts: { events: 3 } });
  expect(aiSkips([{ reason: 'no_answer', count: 9 }])).toEqual([]);
  // The same reason under two outcomes is one finding.
  expect(aiSkips([{ reason: 'no_answer', count: 6 }, { reason: 'no_answer', count: 6 }])).toMatchObject([{ fix: 'add_knowledge', facts: { events: 12 } }]);
});

describe('finishList', () => {
  const many = (n: number, severity: HealthFinding['severity'], name = 'x'): HealthFinding[] => Array.from({ length: n }, (_, i) => ({
    id: `${severity[0]}${String(i).padStart(4, '0')}`, rule: 'flow_step_failing', severity, fix: 'open_runs', item: { kind: 'flow', id: String(i), name, channel: 'whatsapp' }, facts: { failed: i },
  }));

  it('sorts by severity, then count, then id, and merges the same id', () => {
    const { findings, truncated } = finishList([...many(2, 'info'), ...many(2, 'critical'), ...many(1, 'warning'), many(2, 'critical')[0]]);
    expect(findings.map((f) => f.id)).toEqual(['c0001', 'c0000', 'w0000', 'i0001', 'i0000']);
    expect(truncated).toBe(false);
  });

  it('keeps the 80 worst, and stays under 60,000 bytes', () => {
    const capped = finishList([...many(70, 'info'), ...many(20, 'critical')]);
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.findings).toHaveLength(80);
    expect(capped.findings.filter((f) => f.severity === 'critical')).toHaveLength(20);
    const trimmed = finishList(many(80, 'warning', 'あ'.repeat(400)));
    expect(trimmed.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(trimmed.findings))).toBeLessThanOrEqual(60_000);
    expect(trimmed.findings[0].facts.failed).toBe(79);
  });

  it('hashes the findings with their counts', () => {
    const [a] = many(1, 'info');
    expect(findingsHash([a])).toMatch(/^[0-9a-f]{64}$/);
    expect(findingsHash([a])).toBe(findingsHash([{ ...a }]));
    expect(findingsHash([a])).not.toBe(findingsHash([{ ...a, facts: { failed: 1 } }]));
  });
});

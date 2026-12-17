import { describe, expect, it } from 'vitest';

import { explanationSchema, mergeExplanations, modelInput, systemPrompt, validateExplanations } from './explain';
import { parseExplainBody } from './store';
import { chooseFindings, type HealthFinding } from './types';

const ID = '11111111-1111-4111-8111-111111111111';
const finding = (n: number, over: Partial<HealthFinding> = {}): HealthFinding => ({
  id: String(n).repeat(16), rule: 'flow_step_failing', severity: 'critical', fix: 'open_runs',
  item: { kind: 'flow', id: ID, name: 'Asha welcome +14155550100', channel: 'whatsapp' }, step: { key: 'private_key_1', type: 'send_message' },
  reason: 'send_failed', label: 'promo_template', facts: { failed: 12, started: 40 }, related: [{ kind: 'automation', id: ID, name: 'Related name' }], ...over,
});
const two = [finding(1), finding(2, { facts: { failed: 1234, started: 5000 } })];
const item = (over: Record<string, unknown> = {}) => ({ ref: 'F1', why: 'It failed 12 times in 7 days.', next: 'Open the runs.', ...over });

it('sends the model codes and counts only', () => {
  const text = modelInput([...two, finding(3, { step: { key: null, type: 'made_up_type' } })]);
  for (const secret of ['Asha', '4155550100', 'promo_template', 'Related name', ID, 'private_key_1', 'made_up_type', '1'.repeat(16)]) expect(text).not.toContain(secret);
  expect(JSON.parse(text)).toMatchObject({
    window_days: 7,
    findings: [{ ref: 'F1', rule: 'flow_step_failing', step_type: 'send_message', facts: { failed: 12, started: 40 } }, { ref: 'F2' }, { ref: 'F3', step_type: 'other' }],
  });
  expect(systemPrompt('ko')).toContain('Korean');
});

describe('the answer', () => {
  it('rejects extra keys, unknown refs and long or empty text', () => {
    expect(explanationSchema.safeParse({ items: [item()] }).success).toBe(true);
    for (const bad of [{ items: [item({ extra: 1 })] }, { items: [item()], note: 'x' }, { items: [] }, { items: Array(6).fill(item()) },
      { items: [item({ ref: 'F6' })] }, { items: [item({ why: 'x'.repeat(301) })] }, { items: [item({ next: '  ' })] }])
      expect(explanationSchema.safeParse(bad).success).toBe(false);
  });

  it('is dropped whole when any part is not grounded', () => {
    const check = (...items: ReturnType<typeof item>[]) => validateExplanations({ items }, two);
    expect(check(item({ ref: 'F3' }))).toBeNull();
    expect(check(item(), item())).toBeNull();
    expect(check(item(), item({ ref: 'F2', why: 'It failed 99 times.' }))).toBeNull();
    // A number of another finding is not this one's.
    expect(check(item({ ref: 'F2', why: 'It failed 12 times.' }))).toBeNull();
    expect(check(item({ why: 'F1 failed.' }))).toBeNull();
    expect(check(item({ why: 'यह १२ बार हुआ।' }))).toBeNull();
  });

  it('may leave findings out', () => {
    expect(validateExplanations({ items: [item({ ref: 'F2', why: 'It failed 1,234 times.' })] }, two))
      .toEqual({ [two[1].id]: { why: 'It failed 1,234 times.', next: 'Open the runs.' } });
  });
});

it('chooses up to five findings without an explanation, of the item when given', () => {
  const all = [1, 2, 3, 4, 5, 6, 7].map((n) => finding(n));
  expect(chooseFindings(all, { [all[0].id]: { why: 'a', next: 'b' } }).map((f) => f.id[0])).toEqual(['2', '3', '4', '5', '6']);
  const other = { kind: 'flow' as const, id: 'f2', name: null, channel: null };
  const rows = [finding(1, { item: other }), finding(2, { item: other, related: [] })];
  expect(chooseFindings(rows, {}, { kind: 'flow', id: 'f2' })).toHaveLength(2);
  expect(chooseFindings(rows, {}, { kind: 'automation', id: ID })).toHaveLength(1);
  expect(chooseFindings(rows, {}, { kind: 'sequence', id: ID })).toEqual([]);
});

it('drops the other languages, then the older words, when the store would grow too large', () => {
  const words = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`id${i}`, { why: 'x'.repeat(300), next: 'y' }]));
  const fresh = { new: { why: 'a', next: 'b' } };
  expect(mergeExplanations({ en: words(2), es: words(1) }, 'en', fresh)).toEqual({ en: { ...words(2), ...fresh }, es: words(1) });
  expect(Object.keys(mergeExplanations({ es: words(150), en: words(50) }, 'en', fresh))).toEqual(['en']);
  expect(mergeExplanations({ en: words(250) }, 'en', fresh)).toEqual({ en: fresh });
});

it('accepts only the exact explain body', () => {
  expect(parseExplainBody({ run_id: ID })).toEqual({ runId: ID, item: null });
  expect(parseExplainBody({ run_id: ID, item: { kind: 'flow', id: ID } })).toEqual({ runId: ID, item: { kind: 'flow', id: ID } });
  for (const bad of [null, [], 'x', {}, { run_id: 'x' }, { run_id: ID, other: 1 }, { run_id: ID, item: null }, { run_id: ID, item: { kind: 'flow' } },
    { run_id: ID, item: { kind: 'contact', id: ID } }, { run_id: ID, item: { kind: 'flow', id: ID, name: 'x' } }]) expect(parseExplainBody(bad)).toBeNull();
});

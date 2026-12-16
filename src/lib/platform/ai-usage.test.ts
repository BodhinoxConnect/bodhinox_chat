// Platform AI usage helpers: the IST day range a request may ask for, exact dollar-to-micro-USD parsing for
// prices and the cost alert, strict request bodies, and CSV files that carry ids, names and numbers only,
// every cell quoted and formula-safe.
import { describe, expect, it } from 'vitest';
import {
  aiUsageCsv, dollarsToMicro, istToday, parseAiCostAlertInput, parseAiPriceInput, parseAiUsageExport, parseUsageRange, type AiUsageRow,
} from './ai-usage';

// 2026-12-05 20:00 UTC is already 2026-12-06 in India.
const NOW = Date.parse('2026-12-05T20:00:00Z');

const row = (over: Partial<AiUsageRow> = {}): AiUsageRow => ({
  groupKey: 'workspace', accountId: '11111111-1111-4111-8111-111111111111', workspaceName: 'Acme', planId: 'pro', provider: null, model: null,
  day: null, calls: 3, promptTokens: 1000, completionTokens: 200, totalTokens: 1200, costMicroUsd: 1_234_567, unpricedCalls: 1, creditQuarters: 10,
  ...over,
});

describe('parseUsageRange', () => {
  it('defaults to the last 30 IST days, today included', () => {
    expect(istToday(NOW)).toBe('2026-12-06');
    expect(parseUsageRange(new URLSearchParams(), NOW)).toEqual({ from: '2026-11-07', to: '2026-12-06' });
  });

  it('accepts a valid range up to 367 days and refuses everything else', () => {
    expect(parseUsageRange(new URLSearchParams('from=2026-12-01&to=2026-12-01'), NOW)).toEqual({ from: '2026-12-01', to: '2026-12-01' });
    expect(parseUsageRange(new URLSearchParams('from=2025-12-05&to=2026-12-06'), NOW)).toEqual({ from: '2025-12-05', to: '2026-12-06' });
    for (const q of ['from=2025-12-04&to=2026-12-06', 'from=2026-12-02&to=2026-12-01', 'from=2026-02-30&to=2026-03-01', 'from=2026-12-01',
      'from=2026-12-01&to=2026-12-31', "from=2026-12-01'&to=2026-12-02", 'from=20261201&to=20261202']) {
      expect(parseUsageRange(new URLSearchParams(q), NOW), q).toBeNull();
    }
  });
});

describe('dollarsToMicro', () => {
  it('converts typed dollars to integer micro-USD without floating point error', () => {
    expect(dollarsToMicro('0.15')).toBe(150_000);
    expect(dollarsToMicro('0.000001')).toBe(1);
    expect(dollarsToMicro('3')).toBe(3_000_000);
    expect(dollarsToMicro(' 1.1 ')).toBe(1_100_000);
    expect(dollarsToMicro('0.29')).toBe(290_000);
    expect(dollarsToMicro('1000000')).toBe(1_000_000_000_000);
  });

  it('refuses anything that is not a plain non-negative amount', () => {
    for (const v of ['', '-1', '1e3', '0.0000001', '1,5', 'NaN', '1000001', '.5', '5.', 15, null]) expect(dollarsToMicro(v), String(v)).toBeNull();
  });
});

describe('request bodies', () => {
  const price = { provider: 'openrouter', model: 'Anthropic/Claude-Haiku-5.5', kind: 'chat', input: '0.1', output: '0.5', reason: 'List price changed today' };

  it('parses a price, lower-casing the model', () => {
    expect(parseAiPriceInput(price)).toEqual({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', kind: 'chat',
      inputMicroUsdPerMtok: 100_000, outputMicroUsdPerMtok: 500_000, reason: 'List price changed today' });
  });

  it('refuses unknown keys, bad providers, models with spaces, short reasons and bad amounts', () => {
    for (const bad of [{ ...price, extra: 1 }, { ...price, provider: 'Open Router' }, { ...price, model: 'a b' }, { ...price, reason: 'short' },
      { ...price, input: '-1' }, { ...price, kind: 'image' }, { ...price, input: 0.1 }, null, 'x']) {
      expect(parseAiPriceInput(bad)).toBeNull();
    }
  });

  it('parses the cost alert, null turning it off; zero and junk refused', () => {
    expect(parseAiCostAlertInput({ daily: '25', reason: 'Watch for runaway spend' })).toEqual({ dailyMicroUsd: 25_000_000, reason: 'Watch for runaway spend' });
    expect(parseAiCostAlertInput({ daily: null, reason: 'No longer needed here' })).toEqual({ dailyMicroUsd: null, reason: 'No longer needed here' });
    for (const bad of [{ daily: '0', reason: 'Watch for runaway spend' }, { daily: '25', reason: 'short' }, { daily: '25' },
      { daily: '25', reason: 'Watch for runaway spend', x: 1 }]) {
      expect(parseAiCostAlertInput(bad)).toBeNull();
    }
  });

  it('parses an export of one table and refuses the total or an open range', () => {
    expect(parseAiUsageExport({ from: '2026-12-01', to: '2026-12-05', group: 'workspace' }, NOW))
      .toEqual({ range: { from: '2026-12-01', to: '2026-12-05' }, group: 'workspace' });
    expect(parseAiUsageExport({ from: '2026-12-01', to: '2026-12-05', group: 'total' }, NOW)).toBeNull();
    expect(parseAiUsageExport({ group: 'workspace' }, NOW)).toBeNull();
    expect(parseAiUsageExport({ from: '2026-12-01', to: '2026-12-05', group: 'day', content: 'x' }, NOW)).toBeNull();
  });
});

describe('aiUsageCsv', () => {
  it('writes ids, names and numbers only, with cost in dollars and cost per credit', () => {
    const csv = aiUsageCsv('workspace', [row()]);
    expect(csv.startsWith('﻿')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe('"Workspace id","Workspace","Plan","Calls","Input tokens","Output tokens","Total tokens","Cost (USD)","Calls without a price","AI credits","Cost per credit (USD)"');
    expect(lines[1]).toBe('"11111111-1111-4111-8111-111111111111","Acme","pro","3","1000","200","1200","1.234567","1","2.5","0.493827"');
  });

  it('neutralises a workspace name that looks like a formula', () => {
    const csv = aiUsageCsv('workspace', [row({ workspaceName: '=HYPERLINK("http://x")', creditQuarters: 0 })]);
    expect(csv).toContain('"\'=HYPERLINK(""http://x"")"');
    // No credits used: cost per credit is empty, never a division by zero.
    expect(csv.trimEnd().endsWith('"0",""')).toBe(true);
  });

  it('has a fixed column set for every table', () => {
    expect(aiUsageCsv('model', [row({ groupKey: 'chat', provider: 'openrouter', model: 'openrouter/free', accountId: null, workspaceName: null })])
      .split('\r\n')[1]).toBe('"chat","openrouter","openrouter/free","3","1000","200","1200","1.234567","1"');
    expect(aiUsageCsv('day', [row({ groupKey: 'day', day: '2026-12-01' })]).split('\r\n')[1])
      .toBe('"2026-12-01","3","1000","200","1200","1.234567","1","2.5"');
    expect(aiUsageCsv('key_source', [row({ groupKey: 'platform' })]).split('\r\n')[1]).toBe('"platform","3","1000","200","1200","1.234567","1"');
    expect(aiUsageCsv('kind', [row({ groupKey: 'embedding', creditQuarters: 0 })]).split('\r\n')[1])
      .toBe('"embedding","3","1000","200","1200","1.234567","1","0"');
  });
});

/// <reference types="vite/client" />
// Platform AI usage and cost (migration 20270112000000_platform_ai_usage) on PostgreSQL: the console's totals
// equal the sums of the ai_usage_log rows they cover (IST day boundaries, chat vs embeddings, whose key paid,
// per workspace with its plan and settled AI credits, per model, per day); a model used without a price is
// listed as "price missing" until a price is set, and setting one writes one audit row (none when unchanged);
// the daily cost alert lists only the workspaces above it; the CSV holds ids, names and numbers only; and
// neither the tenant app role nor the worker role can call any of it, nor can the console role read the tables.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { closeFixture, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import type { PlatformAdmin } from '@/types/platform';
import {
  aiUsageCsv, exportAiUsage, getAiCostAlert, listMissingAiPrices, listPlatformAiPrices, platformAiUsage, platformAiUsageReport,
  setAiCostAlert, setPlatformAiPrice, type AiPriceInput,
} from './ai-usage';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const pool = () => fixtureOwnerPool();
const tag = randomUUID().slice(0, 8);
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const plan = `aiuse_${tag}`;
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `ai-usage-${tag}@bodhinox.test`, role: 'super_admin', owner: true,
  accountId: randomUUID() };
// A past range nobody else writes into: 1-3 March 2021, India time.
const RANGE = { from: '2021-03-01', to: '2021-03-03' };
const UNPRICED = `vendor/unpriced-${tag}`;
const SECRET_TEXT = `customer said hello ${tag}`;

type Log = { account: string; mode: string; provider: string; model: string; pt: number; ct: number; keySource: string | null; cost: number | null; at: string };
async function insertLog(l: Log) {
  await pool().query(`INSERT INTO ai_usage_log(account_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, key_source,
    cost_micro_usd, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [l.account, l.mode, l.provider, l.model, l.pt, l.ct, l.pt + l.ct, l.keySource, l.cost, l.at]);
}
async function insertCredits(account: string, quarters: number, at: string, state: 'settled' | 'reserved' = 'settled') {
  await pool().query(`INSERT INTO usage_events(account_id, metric, source_key, period, quantity, state, reserved_at, settled_at)
    VALUES ($1, 'ai_credit_quarters', $2, to_char($3::timestamptz AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'), $4, $5, $3, CASE WHEN $5 = 'settled' THEN $3::timestamptz END)`,
  [account, `test:${randomUUID()}`, at, quarters, state]);
}
const audit = async () => (await pool().query<{ action: string; target_ref: string; reason: string; detail: Record<string, unknown> }>(
  'SELECT action, target_ref, reason, detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at, id', [ops.email])).rows;
/** The same sums straight from the rows, as the owner sees them. */
const rowSums = async (where = 'true') => (await pool().query<{ calls: string; pt: string; ct: string; tt: string; cost: string; unpriced: string }>(
  `SELECT count(*) AS calls, COALESCE(sum(prompt_tokens),0) AS pt, COALESCE(sum(completion_tokens),0) AS ct, COALESCE(sum(total_tokens),0) AS tt,
     COALESCE(sum(cost_micro_usd),0) AS cost, count(*) FILTER (WHERE cost_micro_usd IS NULL) AS unpriced
   FROM ai_usage_log WHERE created_at >= '2021-03-01T00:00:00+05:30' AND created_at < '2021-03-04T00:00:00+05:30' AND ${where}`)).rows[0];
const asNumbers = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)]));
const price = (over: Partial<AiPriceInput> = {}): AiPriceInput => ({ provider: 'openrouter', model: UNPRICED, kind: 'chat',
  inputMicroUsdPerMtok: 1_000_000, outputMicroUsdPerMtok: 2_000_000, reason: 'Adding the missing price', ...over });

describe.skipIf(!databases || !platformUrl)('platform AI usage and cost on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await pool().query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'AI usage test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await pool().query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3),($4,$5,$6)", [A, `Usage A ${tag}`, ownerA, B, `=Usage B ${tag}`, ownerB]);
    await pool().query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'AI usage','{"ai_assistant":true}','{"ai_messages":100}')`, [plan]);
    // A is on the test plan; B has no subscription (shown as enterprise, as on Subscribers).
    await pool().query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [A, plan]);

    const logs: Log[] = [
      // Outside the range on both sides of the IST day boundary.
      { account: A, mode: 'auto_reply', provider: 'anthropic', model: 'claude-haiku-5-5', pt: 9, ct: 9, keySource: 'platform', cost: 999, at: '2021-02-28T23:59:00+05:30' },
      { account: A, mode: 'auto_reply', provider: 'anthropic', model: 'claude-haiku-5-5', pt: 9, ct: 9, keySource: 'platform', cost: 999, at: '2021-03-03T18:30:00Z' },
      // Inside: 1 March 00:00 IST is 28 February 18:30 UTC.
      { account: A, mode: 'auto_reply', provider: 'anthropic', model: 'claude-haiku-5-5', pt: 1000, ct: 200, keySource: 'platform', cost: 200, at: '2021-02-28T18:30:00Z' },
      { account: A, mode: 'embedding', provider: 'openai', model: 'text-embedding-3-small', pt: 500, ct: 0, keySource: 'platform', cost: 10, at: '2021-03-02T09:00:00+05:30' },
      { account: A, mode: 'draft', provider: 'openai_compatible', model: 'Vendor/Unpriced-Old', pt: 300, ct: 30, keySource: 'workspace', cost: null, at: '2021-03-02T10:00:00+05:30' },
      { account: B, mode: 'auto_reply', provider: 'openai', model: 'gpt-4o-mini', pt: 2000, ct: 100, keySource: 'workspace', cost: 5000, at: '2021-03-03T23:59:00+05:30' },
      // A row from before key_source was recorded.
      { account: B, mode: 'summary', provider: 'openai', model: 'gpt-4o-mini', pt: 40, ct: 10, keySource: null, cost: null, at: '2021-03-03T12:00:00+05:30' },
    ];
    for (const l of logs) await insertLog(l);
    await insertCredits(A, 8, '2021-03-01T10:00:00+05:30');
    await insertCredits(A, 1, '2021-03-02T10:00:00+05:30');
    await insertCredits(A, 4, '2021-03-02T11:00:00+05:30', 'reserved'); // not settled: not counted
    await insertCredits(A, 4, '2021-02-28T10:00:00+05:30'); // before the range
    await insertCredits(B, 4, '2021-03-03T10:00:00+05:30');
  });

  afterAll(async () => {
    // The platform audit log is append-only: its rows stay (tagged with this run's admin email).
    await pool().query('DELETE FROM platform_ai_model_prices WHERE model = $1', [UNPRICED]);
    await pool().query('DELETE FROM platform_ai_cost_alert');
    await pool().query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
    await pool().query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
    await pool().query('DELETE FROM plans WHERE id=$1', [plan]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('totals equal the sums of the rows in the IST range, with settled AI credits only', async () => {
    const [total] = await platformAiUsage(RANGE, 'total');
    expect(total).toMatchObject({ groupKey: 'total', calls: 5, promptTokens: 3840, completionTokens: 340, totalTokens: 4180, costMicroUsd: 5210,
      unpricedCalls: 2, creditQuarters: 13 });
    const sums = asNumbers(await rowSums());
    expect([total.calls, total.promptTokens, total.completionTokens, total.totalTokens, total.costMicroUsd, total.unpricedCalls])
      .toEqual([sums.calls, sums.pt, sums.ct, sums.tt, sums.cost, sums.unpriced]);
  });

  it('splits chat from embeddings and the Bodhinox key from own keys, each adding up to the total', async () => {
    const kinds = await platformAiUsage(RANGE, 'kind');
    expect(kinds.map((r) => [r.groupKey, r.calls, r.totalTokens, r.costMicroUsd, r.creditQuarters]))
      .toEqual([['chat', 4, 3680, 5200, 13], ['embedding', 1, 500, 10, 0]]);
    const keys = await platformAiUsage(RANGE, 'key_source');
    expect(keys.map((r) => [r.groupKey, r.calls, r.totalTokens, r.costMicroUsd, r.unpricedCalls, r.creditQuarters]))
      .toEqual([['platform', 2, 1700, 210, 0, null], ['workspace', 2, 2430, 5000, 1, null], ['unknown', 1, 50, 0, 1, null]]);
    const [total] = await platformAiUsage(RANGE, 'total');
    for (const split of [kinds, keys]) {
      expect(split.reduce((n, r) => n + r.costMicroUsd, 0)).toBe(total.costMicroUsd);
      expect(split.reduce((n, r) => n + r.totalTokens, 0)).toBe(total.totalTokens);
      expect(split.reduce((n, r) => n + r.calls, 0)).toBe(total.calls);
    }
    expect(asNumbers(await rowSums("key_source = 'platform'")).cost).toBe(210);
  });

  it('keeps the order of both splits when PostgreSQL joins them by sorting', async () => {
    const usage = 'ALTER FUNCTION crm_platform_ai_usage(date, date, text)';
    await pool().query(`${usage} SET enable_hashjoin = off`);
    await pool().query(`${usage} SET enable_nestloop = off`);
    try {
      const raw = await pool().query("SELECT group_key FROM crm_platform_ai_usage('2021-03-01', '2021-03-03', 'key_source')");
      expect(raw.rows.map((r) => r.group_key)).toEqual(['platform', 'unknown', 'workspace']);
      expect((await platformAiUsage(RANGE, 'key_source')).map((r) => r.groupKey)).toEqual(['platform', 'workspace', 'unknown']);
      expect((await platformAiUsage(RANGE, 'kind')).map((r) => r.groupKey)).toEqual(['chat', 'embedding']);
    } finally {
      await pool().query(`${usage} RESET enable_hashjoin`);
      await pool().query(`${usage} RESET enable_nestloop`);
    }
  });

  it('per workspace: name, plan, tokens, cost and settled credits, highest cost first', async () => {
    const rows = (await platformAiUsage(RANGE, 'workspace')).filter((r) => r.accountId === A || r.accountId === B);
    expect(rows.map((r) => [r.accountId, r.workspaceName, r.planId, r.calls, r.totalTokens, r.costMicroUsd, r.unpricedCalls, r.creditQuarters]))
      .toEqual([[B, `=Usage B ${tag}`, 'enterprise', 2, 2150, 5000, 1, 4], [A, `Usage A ${tag}`, plan, 3, 2030, 210, 1, 9]]);
    for (const r of rows) {
      const sums = asNumbers(await rowSums(`account_id = '${r.accountId}'`));
      expect([r.calls, r.totalTokens, r.costMicroUsd]).toEqual([sums.calls, sums.tt, sums.cost]);
    }
  });

  it('per model under the names prices are kept by, and per IST day with every day listed', async () => {
    const models = await platformAiUsage(RANGE, 'model');
    expect(models.map((r) => [r.groupKey, r.provider, r.model, r.calls, r.totalTokens, r.costMicroUsd, r.unpricedCalls])).toEqual([
      ['chat', 'openai', 'gpt-4o-mini', 2, 2150, 5000, 1],
      ['chat', 'anthropic', 'claude-haiku-5-5', 1, 1200, 200, 0],
      ['embedding', 'openai', 'text-embedding-3-small', 1, 500, 10, 0],
      ['chat', 'openrouter', 'vendor/unpriced-old', 1, 330, 0, 1],
    ]);
    const days = await platformAiUsage(RANGE, 'day');
    expect(days.map((r) => [r.day, r.calls, r.totalTokens, r.costMicroUsd, r.creditQuarters]))
      .toEqual([['2021-03-01', 1, 1200, 200, 8], ['2021-03-02', 2, 830, 10, 1], ['2021-03-03', 2, 2150, 5000, 4]]);
    const report = await platformAiUsageReport(RANGE);
    expect(report.total.costMicroUsd).toBe(days.reduce((n, r) => n + r.costMicroUsd, 0));
  });

  it('refuses a reversed or over-long range in the database too', async () => {
    await expect(platformAiUsage({ from: '2021-03-03', to: '2021-03-01' }, 'total')).rejects.toMatchObject({ status: 400, code: 'invalid_usage_range' });
    await expect(platformAiUsage({ from: '2020-01-01', to: '2021-03-01' }, 'total')).rejects.toMatchObject({ status: 400, code: 'invalid_usage_range' });
  });

  it('exports a table as CSV with ids, names and numbers only, and audits the export', async () => {
    const before = (await audit()).length;
    const request = new Request('https://crm.test/api/platform/ai/usage/export', { method: 'POST' });
    const file = await exportAiUsage(ops, { range: RANGE, group: 'workspace' }, request);
    const lines = file.csv.replace(/^﻿/, '').trimEnd().split('\r\n');
    const mine = lines.filter((l) => l.includes(A) || l.includes(B));
    expect(mine).toEqual([
      `"${B}","'=Usage B ${tag}","enterprise","2","2040","110","2150","0.005000","1","1","0.005000"`,
      `"${A}","Usage A ${tag}","${plan}","3","1800","230","2030","0.000210","1","2.25","0.000093"`,
    ]);
    for (const line of lines.slice(1)) {
      const cells = line.slice(1, -1).split('","');
      expect(cells).toHaveLength(11);
      // id, name, plan, then numbers (cost per credit may be empty).
      expect(cells[0]).toMatch(/^[0-9a-f-]{36}$/);
      for (const n of cells.slice(3)) expect(n).toMatch(/^(\d+(\.\d+)?)?$/);
    }
    expect(file.csv).not.toContain(SECRET_TEXT);
    const rows = (await audit()).slice(before);
    expect(rows.map((r) => [r.action, r.detail])).toEqual([['ai_usage.exported', { group: 'workspace', from: RANGE.from, to: RANGE.to, rows: file.rows }]]);
    expect(aiUsageCsv('day', await platformAiUsage(RANGE, 'day')).split('\r\n')).toHaveLength(5);
  });

  it('lists a model used without a price until one is set; a price change writes one audit row, an unchanged one none', async () => {
    // Used now, with no price at the time: stored without a cost. The name is normalised as prices are.
    await insertLog({ account: A, mode: 'auto_reply', provider: 'openai_compatible', model: UNPRICED.toUpperCase(), pt: 70, ct: 7, keySource: 'platform',
      cost: null, at: new Date().toISOString() });
    // A priced model with an old cost-less row is not "missing".
    await insertLog({ account: A, mode: 'auto_reply', provider: 'anthropic', model: 'claude-haiku-5-5', pt: 1, ct: 1, keySource: null, cost: null,
      at: new Date().toISOString() });
    const missing = await listMissingAiPrices(30);
    expect(missing.filter((m) => m.model === UNPRICED)).toEqual([{ provider: 'openrouter', model: UNPRICED, kind: 'chat', calls: 1, totalTokens: 77,
      lastSeen: expect.any(String) }]);
    expect(missing.some((m) => m.model === 'claude-haiku-5-5')).toBe(false);

    const before = (await audit()).length;
    expect(await setPlatformAiPrice(ops, price())).toEqual({ changed: true });
    expect((await listMissingAiPrices(30)).some((m) => m.model === UNPRICED)).toBe(false);
    expect((await listPlatformAiPrices()).find((p) => p.model === UNPRICED)).toMatchObject({ provider: 'openrouter', kind: 'chat',
      inputMicroUsdPerMtok: 1_000_000, outputMicroUsdPerMtok: 2_000_000, source: 'manual' });

    // The same price again: nothing written.
    expect(await setPlatformAiPrice(ops, price({ reason: 'Saving the same price again' }))).toEqual({ changed: false });
    // A new price is a new row from now on; the history is kept.
    await new Promise((r) => setTimeout(r, 5));
    expect(await setPlatformAiPrice(ops, price({ inputMicroUsdPerMtok: 1_500_000, reason: 'Provider raised the price' }))).toEqual({ changed: true });
    expect(Number((await pool().query('SELECT count(*) FROM platform_ai_model_prices WHERE model=$1', [UNPRICED])).rows[0].count)).toBe(2);
    expect((await listPlatformAiPrices()).filter((p) => p.model === UNPRICED).map((p) => p.inputMicroUsdPerMtok)).toEqual([1_500_000]);
    // Calls already made keep the cost they were stored with.
    expect((await pool().query('SELECT cost_micro_usd FROM ai_usage_log WHERE account_id=$1 AND model=$2', [A, UNPRICED.toUpperCase()])).rows[0].cost_micro_usd).toBeNull();

    const rows = (await audit()).slice(before);
    expect(rows.map((r) => [r.action, r.target_ref, r.reason])).toEqual([
      ['ai_price.changed', `openrouter:${UNPRICED}:chat`, 'Adding the missing price'],
      ['ai_price.changed', `openrouter:${UNPRICED}:chat`, 'Provider raised the price'],
    ]);
    expect(rows[0].detail).toMatchObject({ input_micro_usd_per_mtok: 1_000_000, output_micro_usd_per_mtok: 2_000_000, before: null });
    expect(rows[1].detail).toMatchObject({ input_micro_usd_per_mtok: 1_500_000, before: { input_micro_usd_per_mtok: 1_000_000, source: 'manual' } });

    await expect(setPlatformAiPrice(ops, price({ reason: 'short' }))).rejects.toMatchObject({ code: 'reason_required' });
    await expect(setPlatformAiPrice(ops, price({ provider: 'Bad Provider' }))).rejects.toMatchObject({ code: 'invalid_ai_price' });
    await expect(setPlatformAiPrice(ops, price({ inputMicroUsdPerMtok: -1 }))).rejects.toMatchObject({ code: 'invalid_ai_price' });
  });

  it('lists only the workspaces above the daily cost alert, and turning it off lists none', async () => {
    await pool().query('DELETE FROM platform_ai_cost_alert');
    expect(await getAiCostAlert(7)).toMatchObject({ dailyMicroUsd: null, workspaces: [] });
    const now = new Date().toISOString();
    await insertLog({ account: A, mode: 'auto_reply', provider: 'openai', model: 'gpt-4o-mini', pt: 1, ct: 1, keySource: 'platform', cost: 3_000_000, at: now });
    await insertLog({ account: B, mode: 'auto_reply', provider: 'openai', model: 'gpt-4o-mini', pt: 1, ct: 1, keySource: 'platform', cost: 500_000, at: now });

    const before = (await audit()).length;
    expect(await setAiCostAlert(ops, { dailyMicroUsd: 1_000_000, reason: 'Watch for runaway AI spend' })).toEqual({ changed: true });
    expect(await setAiCostAlert(ops, { dailyMicroUsd: 1_000_000, reason: 'Watch for runaway AI spend' })).toEqual({ changed: false });
    const alert = await getAiCostAlert(1);
    expect(alert).toMatchObject({ dailyMicroUsd: 1_000_000, updatedBy: ops.email, days: 1 });
    const mine = alert.workspaces.filter((w) => w.accountId === A || w.accountId === B);
    expect(mine).toEqual([{ accountId: A, workspaceName: `Usage A ${tag}`, planId: plan, day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      // Today's calls by A include the two cost-less ones from the price test.
      costMicroUsd: 3_000_000, calls: 3 }]);
    // The March 2021 rows are long outside the window.
    expect(alert.workspaces.every((w) => w.day >= '2021-12-31')).toBe(true);

    expect(await setAiCostAlert(ops, { dailyMicroUsd: null, reason: 'Alert no longer needed' })).toEqual({ changed: true });
    expect(await getAiCostAlert(7)).toMatchObject({ dailyMicroUsd: null, workspaces: [] });
    const rows = (await audit()).slice(before);
    expect(rows.map((r) => [r.action, r.detail])).toEqual([
      ['ai_cost_alert.changed', { daily_micro_usd: 1_000_000, before: null }],
      ['ai_cost_alert.changed', { daily_micro_usd: null, before: 1_000_000 }],
    ]);
    await expect(setAiCostAlert(ops, { dailyMicroUsd: 0, reason: 'Zero is not an amount' })).rejects.toMatchObject({ code: 'invalid_ai_cost_alert' });
  });

  it('keeps every function away from the app and worker roles, and the tables away from the console role', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    const worker = new pg.Client({ connectionString: databases!.worker });
    const platform = new pg.Client({ connectionString: platformUrl });
    await Promise.all([app.connect(), worker.connect(), platform.connect()]);
    try {
      const denied = expect.objectContaining({ code: '42501' });
      const calls = [
        "SELECT * FROM crm_platform_ai_usage('2021-03-01', '2021-03-03', 'total')",
        "SELECT * FROM crm_platform_ai_usage('2021-03-01', '2021-03-03', 'workspace')",
        'SELECT * FROM crm_platform_ai_prices()',
        'SELECT * FROM crm_platform_ai_prices_missing(30)',
        "SELECT crm_platform_ai_price_set('x@y.test', 'reason long enough', 'openai', 'gpt-4o', 'chat', 1, 1)",
        'SELECT crm_platform_ai_cost_alert(7)',
        "SELECT crm_platform_ai_cost_alert_set('x@y.test', 'reason long enough', 1)",
        `SELECT crm_platform_ai_plan_of('${A}')`,
      ];
      for (const client of [app, worker]) {
        for (const sql of calls) await expect(client.query(sql), sql).rejects.toEqual(denied);
        await expect(client.query('SELECT * FROM platform_ai_cost_alert')).rejects.toEqual(denied);
      }
      // The app role still cannot read what a call cost.
      await expect(app.query('SELECT cost_micro_usd FROM ai_usage_log LIMIT 1')).rejects.toEqual(denied);
      // The console role reads only through the functions.
      for (const sql of ['SELECT * FROM platform_ai_cost_alert', 'SELECT * FROM ai_usage_log LIMIT 1', 'SELECT * FROM platform_ai_model_prices LIMIT 1',
        `SELECT crm_platform_ai_plan_of('${A}')`]) {
        await expect(platform.query(sql), sql).rejects.toEqual(denied);
      }
      const total = (await platform.query("SELECT * FROM crm_platform_ai_usage('2021-03-01', '2021-03-03', 'total')")).rows[0];
      expect(Number(total.cost_micro_usd)).toBe(5210);
    } finally {
      await Promise.all([app.end(), worker.end(), platform.end()]);
    }
  });
});

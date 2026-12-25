// ca1-d: activateVoiceLine, pauseVoiceLine and removeVoiceLine on PostgreSQL through the real worker role: every missing condition refuses and
// writes nothing, another workspace's line, agent and record do not count, and the audit row holds times but never the number.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { activateVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine } from './lines';
import { lineCli } from './line-cli';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const number = () => `9180${randomInt(10 ** 7, 10 ** 8)}`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

type Ready = { t: TenantFixture; agentId: string; lineId: string; number: string };

describe.skipIf(!fixtureDatabaseUrls())('activating, pausing and removing an AI calling line on PostgreSQL (ca1-d)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, mine: Ready, theirs: Ready;
  const accounts = () => [a.accountId, b.accountId];

  /** Everything activation asks for, except the phone company's record. */
  async function ready(t: TenantFixture): Promise<Ready> {
    const phone = number();
    await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES($1, '{"voice_agent":true}', '{"voice_lines":1,"voice_minutes_included":0}', 'line step test', 'ops@example.invalid')`, [t.accountId]);
    const [{ id: agentId }] = await q<{ id: string }>("INSERT INTO ai_agents(account_id, name, enabled) VALUES($1, 'Phone agent', true) RETURNING id::text", [t.accountId]);
    await q('INSERT INTO voice_agent_profiles(account_id, agent_id, enabled) VALUES($1, $2, true)', [t.accountId, agentId]);
    await q('INSERT INTO voice_settings(account_id, enabled, consent_confirmed_at) VALUES($1, true, now())', [t.accountId]);
    const line = await createVoiceLine({ accountId: t.accountId }, { label: 'Front desk', phoneNumber: phone, sipTrunkId: `ST_${randomUUID()}` });
    return { t, agentId, lineId: line.id, number: phone };
  }
  /** A finished report of an unanswered call on a pending line; any column can be overridden. */
  async function record(r: Ready, over: Record<string, unknown> = {}) {
    const row: Record<string, unknown> = { source: 'record', dedupe_key: randomBytes(32).toString('hex'), call_uuid: randomUUID(), direction: 'inbound',
      line_number: r.number, initiated_at: ago(31), ended_at: ago(30), duration_seconds: 0, outcome: 'not_active', processed_at: ago(1), line_id: r.lineId, ...over };
    const names = Object.keys(row);
    await q(`INSERT INTO voice_webhook_receipts(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  }
  const activate = (r: Ready, over: Partial<Parameters<typeof activateVoiceLine>[1]> = {}) => activateVoiceLine({ accountId: r.t.accountId },
    { lineId: r.lineId, agentId: r.agentId, directSipRefusedAt: ago(60), callRangAt: ago(30), ...over });
  const lineOf = async (r: Ready) => (await q<{ status: string; agent_id: string | null }>('SELECT status, agent_id::text FROM voice_lines WHERE id=$1', [r.lineId]))[0];
  const audits = (r: Ready) => q<{ action: string; resource_id: string; metadata: Record<string, unknown> }>(
    "SELECT action, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action IN ('voice.line.activated','voice.line.paused','voice.line.removed') ORDER BY created_at, id", [r.t.accountId]);
  const refused = async (promise: Promise<unknown>, code: string, r = mine) => {
    // Caught at once: a refusal that comes before the reads below must not count as an unhandled rejection.
    const settled = promise.then(() => null, (error: unknown) => error);
    const before = await lineOf(r), log = await audits(r);
    expect(await settled).toMatchObject({ code });
    expect(await lineOf(r)).toEqual(before);
    expect(await audits(r)).toEqual(log);
  };

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicelinestep' }));
    [mine, theirs] = [await ready(a), await ready(b)];
  }, 60_000);
  beforeEach(async () => {
    await q('DELETE FROM voice_webhook_receipts WHERE line_id=ANY($1::uuid[])', [[mine.lineId, theirs.lineId]]);
    await q("UPDATE voice_lines SET status='pending', agent_id=NULL, deleted_at=NULL WHERE account_id=ANY($1::uuid[])", [accounts()]);
    await q('UPDATE voice_settings SET enabled=true WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await q('UPDATE voice_agent_profiles SET enabled=true WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await q('UPDATE ai_agents SET enabled=true WHERE id=ANY($1::uuid[])', [[mine.agentId, theirs.agentId]]);
    await q(`UPDATE account_entitlement_overrides SET features='{"voice_agent":true}' WHERE account_id=ANY($1::uuid[])`, [accounts()]);
  });
  afterAll(async () => {
    if (mine && theirs) await q('DELETE FROM voice_webhook_receipts WHERE line_id=ANY($1::uuid[])', [[mine.lineId, theirs.lineId]]);
    if (a) await cleanupTenants(accounts());
    await closeFixture();
    await disconnectDatabases();
  });

  it('activates a pending line, sets its agent, and audits the two times without the number', async () => {
    await record(mine);
    const sip = ago(60), rang = ago(30), had = (await audits(mine)).length;
    await activate(mine, { directSipRefusedAt: sip, callRangAt: rang });
    expect(await lineOf(mine)).toEqual({ status: 'active', agent_id: mine.agentId });
    const [row, ...more] = (await audits(mine)).slice(had);
    expect(more).toEqual([]);
    expect(row).toEqual({ action: 'voice.line.activated', resource_id: mine.lineId,
      metadata: { via: 'operator_command', direct_sip_refused_at: sip.toISOString(), call_rang_at: rang.toISOString() } });
    expect(JSON.stringify(row)).not.toContain(mine.number);
    expect(await lineOf(theirs)).toEqual({ status: 'pending', agent_id: null });
    // Already active: nothing to activate.
    await refused(activate(mine), 'wrong_status');
  });

  it('refuses while one condition is missing, and writes nothing', async () => {
    await record(mine);
    await refused(activate(mine, { directSipRefusedAt: ago(24 * 60 + 1) }), 'invalid_test_times');
    await refused(activate(mine, { callRangAt: ago(-5) }), 'invalid_test_times');
    await refused(activate(mine, { lineId: randomUUID() }), 'line_not_found');
    await refused(activate(mine, { agentId: randomUUID() }), 'agent_not_ready');

    const change = async (sql: string, undo: string, args: unknown[], code: string) => {
      await q(sql, args);
      await refused(activate(mine), code);
      await q(undo, args);
    };
    const [{ trunk }] = await q<{ trunk: string }>('SELECT sip_trunk_id AS trunk FROM voice_lines WHERE id=$1', [mine.lineId]);
    await change('UPDATE voice_lines SET sip_trunk_id=NULL WHERE id=$1 AND $2::text IS NOT NULL', 'UPDATE voice_lines SET sip_trunk_id=$2 WHERE id=$1', [mine.lineId, trunk], 'no_trunk');
    await change('UPDATE voice_lines SET deleted_at=now() WHERE id=$1', 'UPDATE voice_lines SET deleted_at=NULL WHERE id=$1', [mine.lineId], 'line_not_found');
    await change('UPDATE voice_settings SET enabled=false WHERE account_id=$1', 'UPDATE voice_settings SET enabled=true WHERE account_id=$1', [a.accountId], 'voice_off');
    await change('UPDATE voice_agent_profiles SET enabled=false WHERE agent_id=$1', 'UPDATE voice_agent_profiles SET enabled=true WHERE agent_id=$1', [mine.agentId], 'agent_not_ready');
    await change('UPDATE ai_agents SET enabled=false WHERE id=$1', 'UPDATE ai_agents SET enabled=true WHERE id=$1', [mine.agentId], 'agent_not_ready');
    await q(`UPDATE account_entitlement_overrides SET features='{"voice_agent":false}' WHERE account_id=$1`, [a.accountId]);
    await expect(activate(mine)).rejects.toBeInstanceOf(PlanLimitError);
    expect((await lineOf(mine)).status).toBe('pending');
    await q(`UPDATE account_entitlement_overrides SET features='{"voice_agent":true}' WHERE account_id=$1`, [a.accountId]);
    // Every condition is back.
    await activate(mine);
  });

  it('needs the phone company\'s record of a recent unanswered call on this very line', async () => {
    await refused(activate(mine), 'no_unanswered_record');
    await record(theirs);
    await record(mine, { ended_at: ago(24 * 60 + 5), initiated_at: ago(24 * 60 + 6) });
    // Calls our agent answered.
    await record(mine, { answered_at: ago(31), duration_seconds: 20, outcome: 'matched' });
    await record(mine, { duration_seconds: 20, outcome: 'duration_gap' });
    await record(mine, { direction: 'outbound', outcome: 'outbound' });
    // A webhook does not show that the records are read.
    await record(mine, { source: 'webhook' });
    // Not looked at yet, so nobody knows whose line it is.
    await record(mine, { line_id: null, outcome: 'waiting', processed_at: null });
    await refused(activate(mine), 'no_unanswered_record');
    await record(mine, { duration_seconds: null });
    await activate(mine);
    await q('DELETE FROM voice_webhook_receipts WHERE line_number=$1', [mine.number]);
  });

  it('refuses while a recent call on this line was answered and not by our agent, or is not decided yet', async () => {
    await record(mine);
    // None of these counts: another line, an older call, a webhook, and calls our agent answered.
    await record(theirs, { answered_at: ago(31) });
    await record(mine, { answered_at: ago(24 * 60 + 5), ended_at: ago(24 * 60 + 5), initiated_at: ago(24 * 60 + 6) });
    await record(mine, { answered_at: ago(31), source: 'webhook' });
    await record(mine, { answered_at: ago(31), duration_seconds: 20, outcome: 'matched' });
    await record(mine, { answered_at: ago(31), duration_seconds: 20, outcome: 'duration_gap' });
    for (const over of [{ answered_at: ago(31) }, { duration_seconds: 20 }, { answered_at: ago(31), outcome: 'unseen' }, { answered_at: ago(31), outcome: 'disagrees' },
      { answered_at: ago(31), outcome: 'waiting', processed_at: null }]) {
      const call_uuid = randomUUID();
      await record(mine, { ...over, call_uuid });
      await refused(activate(mine), 'answered_elsewhere');
      await q('DELETE FROM voice_webhook_receipts WHERE call_uuid=$1', [call_uuid]);
    }
    await activate(mine);
  });

  it('removes a pending or paused line, whose number, trunk and place in the plan are free again', async () => {
    const ctx = { accountId: a.accountId };
    const [{ trunk }] = await q<{ trunk: string }>('SELECT sip_trunk_id AS trunk FROM voice_lines WHERE id=$1', [mine.lineId]);
    const again = { label: 'Front desk', phoneNumber: mine.number, sipTrunkId: trunk };
    await refused(removeVoiceLine({ accountId: b.accountId }, mine.lineId), 'line_not_found');
    await record(mine);
    await activate(mine);
    await refused(removeVoiceLine(ctx, mine.lineId), 'wrong_status');
    await pauseVoiceLine(ctx, mine.lineId);
    for (const status of ['ringing', 'dialing', 'in_progress']) {
      const [call] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,line_id,livekit_call_id,max_call_seconds,answered_at)
        VALUES($1,'pstn','inbound',$2,$3,$4,300,CASE WHEN $2::text='in_progress' THEN now() END) RETURNING id::text`, [a.accountId, status, mine.lineId, `SCL_${randomUUID()}`]);
      await refused(removeVoiceLine(ctx, mine.lineId), 'calls_running');
      await q('DELETE FROM voice_calls WHERE id=$1', [call.id]);
    }

    const had = (await audits(mine)).length;
    await removeVoiceLine(ctx, mine.lineId);
    const rows = (await audits(mine)).slice(had);
    expect(rows).toEqual([{ action: 'voice.line.removed', resource_id: mine.lineId, metadata: { via: 'operator_command' } }]);
    await refused(removeVoiceLine(ctx, mine.lineId), 'line_not_found');
    await refused(activate(mine), 'line_not_found');

    // The plan allows one line, so this shows the free place too. Another workspace can take the number and the trunk as well.
    const second = await createVoiceLine(ctx, again);
    expect(second.id).not.toBe(mine.lineId);
    await removeVoiceLine(ctx, second.id);
    await q('UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [theirs.lineId]);
    const third = await createVoiceLine({ accountId: b.accountId }, again);
    await removeVoiceLine({ accountId: b.accountId }, third.id);
    // The other tests use the first line of each workspace again.
    await q('DELETE FROM voice_lines WHERE id=ANY($1::uuid[])', [[second.id, third.id]]);
    await q('UPDATE voice_lines SET deleted_at=NULL WHERE id=ANY($1::uuid[])', [[mine.lineId, theirs.lineId]]);
  });

  it('never reaches another workspace', async () => {
    await record(mine);
    await record(theirs);
    await refused(activateVoiceLine({ accountId: a.accountId }, { lineId: theirs.lineId, agentId: mine.agentId, directSipRefusedAt: ago(60), callRangAt: ago(30) }), 'line_not_found', theirs);
    await refused(activate(mine, { agentId: theirs.agentId }), 'agent_not_ready');
    await activate(theirs);
    await refused(pauseVoiceLine({ accountId: a.accountId }, theirs.lineId), 'line_not_found', theirs);
  });

  it('pauses an active line once, whatever the plan or the settings say, and it can be activated again', async () => {
    await refused(pauseVoiceLine({ accountId: a.accountId }, mine.lineId), 'wrong_status');
    await record(mine);
    await activate(mine);
    await q('UPDATE voice_settings SET enabled=false WHERE account_id=$1', [a.accountId]);
    await q(`UPDATE account_entitlement_overrides SET features='{"voice_agent":false}' WHERE account_id=$1`, [a.accountId]);
    const had = (await audits(mine)).length;
    await pauseVoiceLine({ accountId: a.accountId }, mine.lineId);
    await pauseVoiceLine({ accountId: a.accountId }, mine.lineId);
    expect(await lineOf(mine)).toEqual({ status: 'paused', agent_id: mine.agentId });
    expect((await audits(mine)).slice(had)).toEqual([{ action: 'voice.line.paused', resource_id: mine.lineId, metadata: { via: 'operator_command' } }]);
    await q('UPDATE voice_settings SET enabled=true WHERE account_id=$1', [a.accountId]);
    await q(`UPDATE account_entitlement_overrides SET features='{"voice_agent":true}' WHERE account_id=$1`, [a.accountId]);
    await activate(mine);
    expect((await lineOf(mine)).status).toBe('active');
  });

  it('the command lists only this workspace, with the last four digits', async () => {
    const out: string[] = [];
    expect(await lineCli(['list', '--account', a.accountId], (line) => out.push(line))).toBe(0);
    expect(out).toEqual([`${mine.lineId}  pending  ...${mine.number.slice(-4)}  Front desk`]);
  });
});

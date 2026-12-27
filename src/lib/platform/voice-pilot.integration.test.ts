// The console's pilot figures on a real PostgreSQL (ca3-f): known calls, checks and complaints give the known rates through loadVoicePilot(), as
// the platform role. What the database counts is tested in src/lib/voice/voice-pilot.integration.test.ts. The numbers are invented. Runs only
// against an isolated *test* database.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { loadVoicePilot } from './voice-pilot';

const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
const q = async (sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows;
const NUMBER = '919000012345';

describe.skipIf(!fixtureDatabaseUrls() || !platformUrl)('Console: the pilot figures on PostgreSQL (ca3-f)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'consolepilot' })); }, 60_000);
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM voice_webhook_receipts WHERE call_id IN (SELECT id FROM voice_calls WHERE account_id=$1)', [a.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('known rows give the known rates, for the period asked and per language', async () => {
    const call = async (language: string, days: number, n: number) => {
      const [{ id }] = await q(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,max_call_seconds,language,started_at,answered_at,ended_at,provider_confirmed_at,remote_phone,duration_seconds)
        SELECT $1,'pstn','inbound','completed',$2,300,$3,t,t,t,t,$4,103 FROM (SELECT now()-make_interval(days => $5) AS t) x RETURNING id::text`, [a.accountId, randomUUID(), language, NUMBER, days]);
      await q('INSERT INTO voice_call_metrics(account_id,call_id,reply_p50_ms,reply_p95_ms) VALUES($1,$2,1000,2001)', [a.accountId, id]);
      await q(`INSERT INTO voice_webhook_receipts(source,dedupe_key,call_uuid,direction,initiated_at,ended_at,duration_seconds,call_id) VALUES('record',$1,$2,'inbound',now(),now(),100,$3)`,
        [randomBytes(32).toString('hex'), `consolepilot-${n}`, id]);
      // Of each 20: one opening wrong, 15 tasks done, 60 of 80 details captured, 19 of 20 written right, every wish followed.
      await q(`INSERT INTO voice_call_checks(account_id,call_id,opening_ok,task,asked,captured,written,written_right,opt_out,checked_by) VALUES($1,$2,$3,$4,4,3,1,$5,'honoured',$6)`,
        [a.accountId, id, n > 0, n < 15 ? 'done' : 'not_done', n === 0 ? 0 : 1, a.users.agent.userId]);
      return id as string;
    };
    let last = '';
    for (let n = 0; n < 20; n++) last = await call('hi-IN', 1, n);
    for (let n = 0; n < 20; n++) await call('te-IN', 10, n);
    await q("INSERT INTO voice_dnc_entries(account_id,phone_number,source,call_id) VALUES($1,$2,'key',$3),($1,'919000000001','voice',NULL)", [a.accountId, NUMBER, last]);
    await q("INSERT INTO voice_complaints(account_id,kind,source) VALUES($1,'privacy','operator')", [a.accountId]);

    const load = async (days?: string) => {
      const found = await loadVoicePilot(new URLSearchParams(days && { days }));
      return { ...found, workspaces: found.workspaces.filter((w) => [a.accountId, b.accountId].includes(w.accountId)) };
    };
    const figures = (task: number, captured: number, state: string) => [
      { figure: 'delayP50', part: 20, of: 20, target: 1000, value: 1000, state: 'good' },
      { figure: 'delayP95', part: 20, of: 20, target: 2000, value: 2001, state: 'below' },
      { figure: 'opening', part: 19, of: 20, target: 100, value: 95, state: 'below' },
      { figure: 'task', part: 15, of: 20, target: task, value: 75, state },
      { figure: 'captured', part: 60, of: 80, target: captured, value: 75, state },
      { figure: 'written', part: 19, of: 20, target: 95, value: 95, state: 'good' },
      { figure: 'optOut', part: 20, of: 20, target: 100, value: 100, state: 'good' },
      { figure: 'minutes', part: 2060, of: 2000, target: 3, value: 3, state: 'good' }];
    const hindi = { language: 'hi-IN', calls: 20, timedCalls: 20, providerCalls: 20, optOutsVoice: 0, optOutsKey: 1, figures: figures(80, 85, 'below') };
    const telugu = { ...hindi, language: 'te-IN', optOutsKey: 0, figures: figures(70, 75, 'good') };
    const workspace = { accountId: a.accountId, accountName: expect.any(String), complaintsOperator: 1, complaintsAuthority: 0, complaintsState: 'below', optOutsVoiceOther: 1, optOutsKeyOther: 0 };
    expect(await load('7')).toMatchObject({ days: '7', workspaces: [{ ...workspace, languages: [hindi] }] });
    const usual = await load();
    expect(usual).toEqual({ linesOn: false, days: '14', workspaces: [{ ...workspace, languages: [hindi, telugu] }] });
    // Also proves that no count is left as a BigInt, which cannot be sent.
    const sent = JSON.stringify(usual);
    for (const secret of [NUMBER, last, 'consolepilot-1"', a.users.agent.userId]) expect(sent).not.toContain(secret);
  });
});

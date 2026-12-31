// v1.4-m on PostgreSQL (Meta's HTTP faked): people held back by an A/B campaign get exactly one message, of one version,
// through the timer, a member's choice, both at once, pause, cancel, opt-out and merge; tenancy and the switch.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', async (original) => ({ ...(await original<object>()), dispatchWebhookEvent: hooks.dispatch }));
// The real minimum is 100 per version; three keeps the audiences small.
vi.mock('./ab-test-flag', async (original) => ({ ...(await original<object>()), AB_MIN_RECIPIENTS: 3 }));

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { outboundMessagesCommitted } from '@/lib/billing/limits';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { encrypt } from '@/lib/whatsapp/encryption';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { versionTemplateUnavailable } from './ab-variants';
import { abHoldout, beginAbWait, chooseAbWinner, decideAbWinner } from './ab-winner';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { cancelRemainingBroadcast, pauseBroadcast, unpauseBroadcast } from './pause';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), agent = randomUUID(), outsider = randomUUID();
const scope: TenantContext = { accountId: A, userId: agent, role: 'agent' };
const foreign: TenantContext = { accountId: B, userId: outsider, role: 'owner' };
const worker: TenantContext = { accountId: A, role: 'owner' };
const seed = String(Date.now()).slice(-7);
const contacts = Array.from({ length: 14 }, (_, n) => ({ id: randomUUID(), name: `Person ${n}`, phone: `416${seed}${String(n).padStart(2, '0')}` }));
const tpl = { a: randomUUID(), b: randomUUID(), plain: randomUUID(), tracked: randomUUID(), tracked2: randomUUID() };
let owner: pg.Client;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

const varsA = { '1': { type: 'field' as const, value: 'name' as const } };
const varsB = { '1': { type: 'static' as const, value: 'Hello' }, '2': { type: 'field' as const, value: 'phone' as const } };
const half = { percent: 50, metric: 'read' as const, waitHours: 4 };
const versionB = { templateId: tpl.b, variables: varsB };
const csv = (people: typeof contacts) => ({ type: 'csv' as const, consentConfirmed: true, allowDuplicates: true, csvContacts: people.map((c) => ({ phone: `+${c.phone}` })) });
const create = async (over: Record<string, unknown> = {}, holdout: object | null = half) => (await createCampaign(scope, {
  name: `Hold ${randomUUID()}`, templateId: tpl.a, variables: varsA, audience: { type: 'all' }, abTest: { ...versionB, ...(holdout ? { holdout } : {}) }, ...over })).id;
interface Row { id: string; contact_id: string | null; status: string; position: number | null; template_params: string[]; error_message: string | null; name: string | null; phone: string | null }
const recipients = (id: string): Promise<Row[]> => all(`SELECT r.id, r.contact_id, r.status, r.template_params, r.error_message, v.position, c.name, c.phone
  FROM broadcast_recipients r LEFT JOIN broadcast_variants v ON v.id=r.variant_id LEFT JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY r.id`, [id]);
const heldRows = async (id: string) => (await recipients(id)).filter((r) => r.status === 'held');
const state = (id: string) => one('SELECT state, choice_reason, decided_by, result, decide_at FROM broadcast_ab_holdouts WHERE broadcast_id=$1', [id]);
const campaign = (id: string) => one('SELECT status, template_name FROM broadcasts WHERE id=$1', [id]);
const job = (id: string, key: string): Promise<(Job & { status: string; run_at: Date }) | undefined> => one('SELECT * FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:${key}`]);

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const sent = () => fetchMock.mock.calls.map(([, init]) => { const body = JSON.parse(String(init?.body)); return { to: body.to as string, template: body.template.name as string }; });

/** Runs one queued job as the worker does: claimed, handled, done. */
async function run(id: string, key: string) {
  const row = await job(id, key);
  if (!row) throw new Error(`no job ${key}`);
  await owner.query("UPDATE jobs SET status='running' WHERE id=$1", [row.id]);
  await handleJob(row);
  await owner.query("UPDATE jobs SET status='done' WHERE id=$1 AND status='running'", [row.id]);
}
/** Sends the sample, so the wait starts. */
const sample = async (id: string) => { await run(id, 'initial'); expect((await state(id)).state).toBe('waiting'); };
const releasePass = (id: string) => run(id, 'ab_release');
/** Everyone in the sample got it; `reads` of A and of B opened it. */
async function outcome(id: string, reads: readonly [number, number]) {
  const rows = (await recipients(id)).filter((r) => r.position !== null);
  for (const position of [0, 1] as const)
    for (const [i, r] of rows.filter((x) => x.position === position).entries())
      await owner.query('UPDATE broadcast_recipients SET status=$2 WHERE id=$1', [r.id, i < reads[position] ? 'read' : 'delivered']);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('A/B hold-out on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Holdout test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[agent, outsider]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Holdout A',$2),($3,'Holdout B',$4)", [A, agent, B, outsider]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($3,$4,'owner')", [A, agent, B, outsider]);
    await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,is_default)
      VALUES($1,$2,$3,'waba-ho',$4,'connected',now(),true)`, [A, agent, `82${seed}`, encrypt('test-only-token')]);
    const link = JSON.stringify([{ type: 'URL', text: 'Shop', url: 'https://app.example.invalid/r/{{1}}' }]);
    for (const [id, name, body, buttons] of [[tpl.a, 'ho_a', 'A {{1}}', null], [tpl.b, 'ho_b', 'B {{1}} {{2}}', null], [tpl.plain, 'ho_plain', 'Plain', null],
      [tpl.tracked, 'ho_t1', 'T {{1}}', link], [tpl.tracked2, 'ho_t2', 'U {{1}}', link]])
      await owner.query(`INSERT INTO message_templates(id,account_id,user_id,name,category,language,body_text,status,waba_id,buttons)
        VALUES($1,$2,$3,$4,'Marketing','en_US',$5,'APPROVED','waba-ho',$6::jsonb)`, [id, A, agent, name, body, buttons]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[agent, outsider]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
    vi.stubGlobal('fetch', fetchMock);
    for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    hooks.dispatch.mockClear();
    fetchMock.mockReset().mockImplementation(async () => Response.json({ messages: [{ id: `wamid.ho.${randomUUID()}` }] }));
    // A fresh audience each time: tests opt people out and delete them.
    await owner.query('DELETE FROM contacts WHERE account_id=$1', [A]);
    for (const c of contacts) await owner.query('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [c.id, A, agent, c.name, c.phone]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("holds the exact share, splits the rest evenly, and freezes both versions' values", async () => {
    for (const [people, percent, held] of [[14, 50, 7], [13, 30, 3], [13, 10, 1], [10, 50, 5]]) {
      const id = await create({ audience: csv(contacts.slice(0, people)) }, { ...half, percent });
      const rows = await recipients(id);
      const count = (p: number | null) => rows.filter((r) => r.position === p).length;
      expect([rows.length, count(null)]).toEqual([people, held]);
      expect(Math.abs(count(0) - count(1))).toBeLessThanOrEqual(1);
      expect(rows.every((r) => (r.position === null) === (r.status === 'held'))).toBe(true);
      for (const r of rows)
        expect(r.template_params).toEqual(r.position === 0 ? [r.name] : r.position === 1 ? ['Hello', r.phone] : [r.name, 'Hello', r.phone]);
      expect(await state(id)).toMatchObject({ state: 'sampling', decide_at: null });
    }
    // A contact on three CSV rows is wholly held or wholly in one version.
    const id = await create({ audience: csv([...contacts, contacts[0], contacts[0], contacts[1]]) });
    const groups = new Map<string, Set<number | null>>();
    for (const r of await recipients(id)) groups.set(r.contact_id!, (groups.get(r.contact_id!) ?? new Set()).add(r.position));
    expect([...groups.values()].every((g) => g.size === 1)).toBe(true);
    expect([...groups.values()].filter((g) => g.has(null))).toHaveLength(7);
  });

  it('refuses a hold-out that could not work, and writes nothing', async () => {
    const total = async () => (await one('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [A])).n;
    const before = await total();
    const refused = (made: Promise<unknown>, match: RegExp) => expect(made).rejects.toMatchObject({ status: 400, message: expect.stringMatching(match) });
    for (const bad of [{ ...half, percent: 9 }, { ...half, percent: 51 }, { ...half, waitHours: 73 }, { ...half, metric: 'orders' }, { ...half, extra: 1 }])
      await refused(create({}, bad), /Invalid/);
    await refused(create({ audience: csv(contacts.slice(0, 9)) }, { ...half, percent: 10 }), /too small/);
    await refused(create({ audience: csv(contacts.slice(0, 2)) }), /Too few people/);
    await refused(create({}, { ...half, metric: 'click' }), /tracked link button/);
    const offer = { offerExpirationTimeMs: Date.now() + 2 * 3_600_000 };
    await refused(create({ sendExtras: offer }), /offer ends before/);
    await refused(create({ abTest: { ...versionB, sendExtras: offer, holdout: half } }), /offer ends before/);
    expect(await total()).toBe(before);
    await expect(create({ templateId: tpl.tracked, trackedUrl: 'https://shop.example/x',
      abTest: { templateId: tpl.tracked2, variables: varsA, holdout: { ...half, metric: 'click' } } })).resolves.toEqual(expect.any(String));
  });

  it('sends the sample, waits, then gives everyone held the better version: one message each, finished once', async () => {
    for (const [reads, winner] of [[[1, 3], 1], [[3, 1], 0]] as const) {
      fetchMock.mockClear(); hooks.dispatch.mockClear();
      await owner.query('UPDATE contacts SET name=$2 WHERE id=$1', [contacts[0].id, contacts[0].name]);
      const id = await create();
      const start = Date.now();
      await sample(id);
      expect(sent()).toHaveLength(7);
      expect((await campaign(id)).status).toBe('sending');
      expect(hooks.dispatch).not.toHaveBeenCalled();
      const timer = (await job(id, 'ab_decide'))!;
      expect(timer).toMatchObject({ type: 'broadcast.ab_decide', status: 'pending', payload: { broadcastId: id } });
      expect(Math.abs(timer.run_at.getTime() - start - 4 * 3_600_000)).toBeLessThan(60_000);
      await outcome(id, reads);
      const waiting = await heldRows(id);
      // Edited while held: the values stay those of the day the campaign was made.
      await owner.query("UPDATE contacts SET name='Changed' WHERE id=$1", [waiting[0].contact_id]);

      await run(id, 'ab_decide');
      expect(await state(id)).toMatchObject({ state: 'released', decided_by: 'auto', result: { tie: false, a: { hits: reads[0] }, b: { hits: reads[1] } } });
      expect((await campaign(id)).template_name).toBe(winner ? 'ho_b' : 'ho_a');
      const after = new Map((await recipients(id)).map((r) => [r.id, r]));
      for (const r of waiting)
        expect(after.get(r.id)).toMatchObject({ status: 'pending', position: winner, template_params: winner ? ['Hello', r.phone] : [r.template_params[0]] });
      expect(hooks.dispatch).not.toHaveBeenCalled();
      await releasePass(id);
      await run(id, 'ab_decide');
      const got = sent();
      expect(got).toHaveLength(14);
      expect(new Set(got.map((r) => r.to)).size).toBe(14);
      expect(new Set(got.slice(7).map((r) => r.template))).toEqual(new Set([winner ? 'ho_b' : 'ho_a']));
      expect((await campaign(id)).status).toBe('sent');
      expect((hooks.dispatch.mock.calls as unknown[][]).filter((c) => c[2] === 'broadcast.completed')).toHaveLength(1);
    }
  });

  it('cuts the values right for a version without variables, and sends A on a tie', async () => {
    const id = await create({ templateId: tpl.plain, variables: {} });
    const waiting = await heldRows(id);
    expect(waiting[0].template_params).toHaveLength(2);
    await sample(id);
    await outcome(id, [0, 0]);
    await run(id, 'ab_decide');
    expect((await state(id)).result).toMatchObject({ tie: true });
    const rows = (await recipients(id)).filter((r) => waiting.some((w) => w.id === r.id));
    expect(rows.every((r) => r.position === 0 && r.template_params.length === 0)).toBe(true);
    await releasePass(id);
    expect(new Set(sent().slice(7).map((r) => r.template))).toEqual(new Set(['ho_plain']));
  });

  it('asks a person when the sample is too small, with one alert, and then sends their choice', async () => {
    const id = await create({ audience: csv(contacts.slice(0, 6)) });
    await sample(id);
    await outcome(id, [0, 1]);
    fetchMock.mockClear();
    await run(id, 'ab_decide');
    await run(id, 'ab_decide');
    expect(await state(id)).toMatchObject({ state: 'needs_choice', choice_reason: 'small_sample' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await heldRows(id)).toHaveLength(3);
    expect(await all('SELECT user_id, type FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [A, `%campaign-ab-choice:${id}%`])).toEqual([{ user_id: agent, type: 'campaign_finished' }]);
    expect(await chooseAbWinner(scope, id, 'B')).toBe(3);
    expect(await state(id)).toMatchObject({ state: 'released', decided_by: 'manual' });
    expect(await one("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='campaigns.ab_released' AND resource_id=$2", [A, id]))
      .toEqual({ user_id: agent, metadata: { broadcast_id: id, winner: 'B', decided_by: 'manual', released: 3 } });
    await releasePass(id);
    expect(sent().map((r) => r.template)).toEqual(['ho_b', 'ho_b', 'ho_b']);
  });

  it('releases once: two clicks together, and a click racing the timer', async () => {
    for (const rivals of [(id: string) => [chooseAbWinner(scope, id, 'A'), chooseAbWinner(scope, id, 'B')], (id: string) => [chooseAbWinner(scope, id, 'A'), decideAbWinner(A, id, randomUUID())]]) {
      const id = await create();
      await sample(id);
      await outcome(id, [0, 3]);
      const results = await Promise.allSettled(rivals(id));
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 409, code: 'already_released' });
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(await all("SELECT id FROM audit_logs WHERE account_id=$1 AND action='campaigns.ab_released' AND resource_id=$2", [A, id])).toHaveLength(1);
      expect(await all('SELECT id FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:ab_release`])).toHaveLength(1);
      fetchMock.mockClear();
      await releasePass(id);
      expect(sent()).toHaveLength(7);
      expect(new Set(sent().map((r) => r.template)).size).toBe(1);
    }
  });

  it('takes an early choice only once the sample is out', async () => {
    const id = await create();
    await expect(chooseAbWinner(scope, id, 'A')).rejects.toMatchObject({ status: 409, code: 'sample_sending' });
    await sample(id);
    expect(await chooseAbWinner(scope, id, 'A')).toBe(7);
    await expect(chooseAbWinner(scope, id, 'B')).rejects.toMatchObject({ status: 409, code: 'already_released' });
    await run(id, 'ab_decide');
    expect(await state(id)).toMatchObject({ decided_by: 'manual' });
    await expect(chooseAbWinner(scope, await create({}, null), 'A')).rejects.toMatchObject({ status: 404 });
  });

  it('never sends to a held person who opted out, was blocked or was deleted', async () => {
    const id = await create();
    await sample(id);
    const [out, blocked, deleted] = await heldRows(id);
    await owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out.contact_id]);
    await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contact_id]);
    await owner.query('DELETE FROM contacts WHERE id=$1', [deleted.contact_id]);
    fetchMock.mockClear();
    await chooseAbWinner(scope, id, 'B');
    await releasePass(id);
    expect(sent()).toHaveLength(4);
    const after = await recipients(id);
    for (const r of [out, blocked, deleted]) {
      expect(sent().some((s) => s.to === r.phone)).toBe(false);
      expect(after.find((x) => x.id === r.id)).toMatchObject({ status: 'failed', error_message: expect.stringMatching(/./) });
    }
  });

  it('gives a held person merged with someone of the sample, or with another held person, no second message', async () => {
    const id = await create({ audience: { type: 'all' } });
    await sample(id);
    const inSample = (await recipients(id)).find((r) => r.position === 0)!;
    const [x, y, z] = await heldRows(id);
    // What crm_merge_contacts does to these rows: the merged contact's point at the kept one.
    await owner.query('UPDATE broadcast_recipients SET contact_id=$2 WHERE id=$1', [x.id, inSample.contact_id]);
    await owner.query('UPDATE broadcast_recipients SET contact_id=$2 WHERE id=$1', [y.id, z.contact_id]);
    expect(await chooseAbWinner(scope, id, 'B')).toBe(5);
    await releasePass(id);
    const got = sent().map((r) => r.to);
    expect(got).toHaveLength(12);
    expect(new Set(got).size).toBe(12);
    expect((await recipients(id)).filter((r) => r.status === 'cancelled')).toHaveLength(2);
  });

  it('waits for the send window after a release', async () => {
    const id = await create();
    await sample(id);
    const now = new Date(), minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    await owner.query("UPDATE broadcasts SET send_window_start=$2, send_window_end=$3, send_window_time_zone='UTC' WHERE id=$1", [id, (minute + 120) % 1440, (minute + 180) % 1440]);
    fetchMock.mockClear();
    await chooseAbWinner(scope, id, 'A');
    await releasePass(id);
    expect(fetchMock).not.toHaveBeenCalled();
    const release = (await job(id, 'ab_release'))!;
    expect(await all("SELECT status FROM jobs WHERE dedupe_key=$1 AND run_at > now() + interval '1 hour'", [`broadcast:${id}:window:${release.id}`])).toEqual([{ status: 'pending' }]);
  });

  it('decides nothing while paused; Resume puts the timer back, and a choice resumes by itself', async () => {
    const id = await create();
    await sample(id);
    await outcome(id, [0, 2]);
    await pauseBroadcast(scope, id);
    await run(id, 'ab_decide');
    expect(await state(id)).toMatchObject({ state: 'waiting' });
    expect((await job(id, 'ab_decide'))!.status).toBe('done');
    // Resume: back to sending and the initial pass again, which finds nobody pending.
    await owner.query("UPDATE broadcast_ab_holdouts SET decide_at=now() - interval '1 hour' WHERE broadcast_id=$1", [id]);
    await unpauseBroadcast(scope, id);
    await run(id, 'initial');
    expect(await job(id, 'ab_decide')).toMatchObject({ status: 'pending' });
    await run(id, 'ab_decide');
    expect(await state(id)).toMatchObject({ state: 'released', decided_by: 'auto' });

    const second = await create();
    await sample(second);
    await pauseBroadcast(scope, second);
    expect(await chooseAbWinner(scope, second, 'A')).toBe(7);
    expect((await campaign(second)).status).toBe('sending');
  });

  it('a "Retry failed" stopped because the number was disconnected puts the timer back and finishes nothing', async () => {
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', 'true');
    const id = await create();
    fetchMock.mockImplementation(async () => Response.json({ error: { message: '(#131000) no', code: 131000 } }, { status: 400 }));
    await sample(id);
    // The timer fired while the campaign was held.
    await owner.query("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`broadcast:${id}:ab_decide`]);
    hooks.dispatch.mockClear();
    fetchMock.mockImplementation(async () => {
      await owner.query("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE account_id=$1", [A]);
      return Response.json({ messages: [{ id: `wamid.ho.${randomUUID()}` }] });
    });
    try {
      await handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: A, payload: { broadcastId: id, scope: 'failed', retryId: randomUUID() }, attempts: 1, max_attempts: 5, lease_token: randomUUID() } as Job);
    } finally {
      await owner.query("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE account_id=$1", [A, encrypt('test-only-token')]);
    }
    expect(await campaign(id)).toMatchObject({ status: 'sending' });
    expect([(await heldRows(id)).length, (await state(id)).state, (await job(id, 'ab_decide'))!.status]).toEqual([7, 'waiting', 'pending']);
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it('cancels held people with "Cancel remaining", for good', async () => {
    const id = await create();
    await sample(id);
    expect(await cancelRemainingBroadcast(scope, id)).toEqual({ cancelled: 7, heldForReview: 0 });
    await run(id, 'ab_decide');
    await beginAbWait(A, id);
    await expect(chooseAbWinner(scope, id, 'A')).rejects.toMatchObject({ status: 409, code: 'not_active' });
    expect((await recipients(id)).filter((r) => r.status === 'cancelled')).toHaveLength(7);
    expect(await job(id, 'ab_release')).toBeUndefined();
    expect((await campaign(id)).status).toBe('cancelled');
  });

  it("checks the winner's template and offer, and stops caring about the loser's", async () => {
    const setStatus = (template: string, value: string) => owner.query('UPDATE message_templates SET status=$2 WHERE id=$1', [template, value]);
    const halt = (name: string) => withTenant(worker, (tx) => haltCampaigns(tx, A, { reason: 'template_unavailable', templateName: name, templateLanguage: 'en_US' }), getWorkerPrisma());
    try {
      const id = await create();
      await sample(id);
      await outcome(id, [3, 0]);
      await setStatus(tpl.a, 'PAUSED');
      await run(id, 'ab_decide');
      expect(await state(id)).toMatchObject({ state: 'needs_choice', choice_reason: 'template_unavailable' });
      await halt('ho_a');
      expect((await campaign(id)).status).toBe('paused');
      await expect(chooseAbWinner(scope, id, 'A')).rejects.toMatchObject({ status: 409, code: 'template_unavailable' });
      expect(await chooseAbWinner(scope, id, 'B')).toBe(7);
      // A lost: its template pauses nothing any more, and Resume does not ask for it.
      await halt('ho_a');
      expect(await campaign(id)).toEqual({ status: 'sending', template_name: 'ho_b' });
      expect(await withTenant(scope, (tx) => versionTemplateUnavailable(tx, A, id))).toBe(false);
      fetchMock.mockClear();
      await releasePass(id);
      expect(sent().map((r) => r.template)).toEqual(Array(7).fill('ho_b'));
    } finally { await setStatus(tpl.a, 'APPROVED'); }

    const id = await create();
    await sample(id);
    await owner.query(`UPDATE broadcast_variants SET template_variables=jsonb_build_object($2::text, '{"offerExpirationTimeMs":1000}'::jsonb) WHERE broadcast_id=$1 AND position=1`, [id, CAMPAIGN_SEND_EXTRAS_KEY]);
    await expect(chooseAbWinner(scope, id, 'B')).rejects.toMatchObject({ status: 409, code: 'offer_ended' });
    expect(await heldRows(id)).toHaveLength(7);
  });

  it('retries the failed people of the winner without those of a lost version Meta paused, so nothing pauses', async () => {
    const id = await create();
    await sample(id);
    await outcome(id, [0, 3]);
    await run(id, 'ab_decide');
    await releasePass(id);
    const rows = await recipients(id);
    const lost = rows.filter((r) => r.position === 0), won = rows.filter((r) => r.position === 1).slice(0, 2);
    // Failed by Meta after it accepted them: a retry sends them again under a new intent. The lost ones are the oldest.
    await owner.query("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE id=ANY($1::uuid[])", [[...lost, ...won].map((r) => r.id)]);
    await owner.query("UPDATE broadcast_recipients SET created_at=created_at - interval '1 hour' WHERE id=ANY($1::uuid[])", [lost.map((r) => r.id)]);
    const retry = async () => {
      fetchMock.mockClear();
      const retryId = randomUUID();
      await owner.query("INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('broadcast.dispatch',$1,$2,$3)", [A, JSON.stringify({ broadcastId: id, scope: 'failed', retryId }), `broadcast:${id}:retry:${retryId}`]);
      await run(id, `retry:${retryId}`);
      return sent();
    };
    const rowsOfLost = () => all('SELECT status, whatsapp_message_id IS NOT NULL AS kept, retry_generation FROM broadcast_recipients WHERE id=ANY($1::uuid[])', [lost.map((r) => r.id)]);
    await owner.query("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [tpl.a]);
    try {
      expect((await retry()).sort((a, b) => a.to.localeCompare(b.to)))
        .toEqual(won.map((r) => ({ to: r.phone, template: 'ho_b' })).sort((a, b) => a.to!.localeCompare(b.to!)));
      expect((await campaign(id)).status).toBe('sent');
      expect(await rowsOfLost()).toEqual(lost.map(() => ({ status: 'failed', kept: true, retry_generation: 0 })));
      // Only the lost version is left: nothing is sent and nothing pauses.
      expect(await retry()).toEqual([]);
      expect((await campaign(id)).status).toBe('sent');
    } finally { await owner.query("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [tpl.a]); }
    // Approved again: they can be retried, with their own version.
    expect((await retry()).map((r) => r.template)).toEqual(lost.map(() => 'ho_a'));
  });

  it('keeps held people out of "Retry failed" and an unclear sample send under review', async () => {
    const id = await create();
    fetchMock.mockImplementationOnce(() => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    await sample(id);
    const failed = (await recipients(id)).find((r) => r.position !== null && r.status === 'sent')!;
    await owner.query("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE id=$1", [failed.id]);
    fetchMock.mockClear();
    const retryId = randomUUID();
    await owner.query("INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('broadcast.dispatch',$1,$2,$3)", [A, JSON.stringify({ broadcastId: id, scope: 'failed', retryId }), `broadcast:${id}:retry:${retryId}`]);
    await run(id, `retry:${retryId}`);
    expect(sent()).toEqual([{ to: failed.phone, template: failed.position ? 'ho_b' : 'ho_a' }]);
    expect(await heldRows(id)).toHaveLength(7);
    expect(await state(id)).toMatchObject({ state: 'waiting' });
    expect((await campaign(id)).status).toBe('sending');
  });

  it("counts held people in the month's committed messages until they are sent or cancelled", async () => {
    const committed = () => withTenant(worker, (tx) => outboundMessagesCommitted(tx, A), getWorkerPrisma());
    const before = await committed();
    const id = await create();
    expect(await committed()).toBe(before + 14);
    await cancelRemainingBroadcast(scope, id);
    expect(await committed()).toBe(before);
  });

  it('releases nothing while the workspace is suspended, by timer or by hand, and the timer asks again later', async () => {
    const id = await create();
    await sample(id);
    await outcome(id, [0, 2]);
    await owner.query("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'test','ops@example.invalid')", [A]);
    try {
      await run(id, 'ab_decide');
      const first = (await job(id, 'ab_decide'))!.id;
      // Paused, so the timer of this hold ended without a next one; Resume runs the first timer again with the same id.
      await owner.query("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`broadcast:${id}:ab_decide:${first}`]);
      await run(id, 'ab_decide');
      expect(await job(id, `ab_decide:${first}`)).toMatchObject({ status: 'pending' });
      expect(await state(id)).toMatchObject({ state: 'waiting' });
      await expect(chooseAbWinner(scope, id, 'A')).rejects.toMatchObject({ status: 402 });
    } finally { await owner.query('DELETE FROM account_lifecycle WHERE account_id=$1', [A]); }
    expect(await heldRows(id)).toHaveLength(7);
    const again = `ab_decide:${(await job(id, 'ab_decide'))!.id}`;
    const minutes = ((await job(id, again))!.run_at.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(55);
    expect(minutes).toBeLessThan(65);
    await run(id, again);
    expect(await state(id)).toMatchObject({ state: 'released', decided_by: 'auto' });
    expect(await heldRows(id)).toEqual([]);
  });

  it('stays inside the workspace: members read their own, only the worker writes, a foreign winner is refused', async () => {
    const id = await create(), second = await create();
    const read = (ctx: TenantContext) => withTenant(ctx, (tx) => abHoldout(tx, ctx.accountId, id));
    expect(await read(scope)).toEqual({ percent: 50, metric: 'read', wait_hours: 4, state: 'sampling', decide_at: null, choice_reason: null, decided_by: null, result: null, winner: null, held: 7 });
    expect(await read(foreign)).toBeNull();
    expect(await withTenant(foreign, (tx) => tx.$queryRaw`SELECT 1 FROM broadcast_ab_holdouts`)).toEqual([]);
    await expect(chooseAbWinner(foreign, id, 'A')).rejects.toMatchObject({ status: 404 });
    const writes: ((tx: Tx) => Promise<number>)[] = [
      (tx) => tx.$executeRaw`INSERT INTO broadcast_ab_holdouts(account_id,broadcast_id,hold_percent,metric,wait_hours,split_at) VALUES(${A}::uuid,${id}::uuid,20,'read',1,0)`,
      (tx) => tx.$executeRaw`UPDATE broadcast_ab_holdouts SET state='waiting' WHERE broadcast_id=${id}::uuid`,
      (tx) => tx.$executeRaw`DELETE FROM broadcast_ab_holdouts WHERE broadcast_id=${id}::uuid`,
    ];
    for (const write of writes) await expect(withTenant(scope, write)).rejects.toThrow(/permission denied/);
    await expect(owner.query(`UPDATE broadcast_ab_holdouts SET state='released', decided_by='auto', released_at=now(),
      winner_variant_id=(SELECT id FROM broadcast_variants WHERE broadcast_id=$2 LIMIT 1) WHERE broadcast_id=$1`, [id, second])).rejects.toThrow('broadcast_ab_holdouts_winner_fkey');
    await owner.query('DELETE FROM broadcasts WHERE id=$1', [id]);
    expect(await state(id)).toBeUndefined();
  });

  it('with the switch off refuses a hold-out, still decides one already waiting, and other campaigns hold nobody', async () => {
    const id = await create();
    await sample(id);
    await outcome(id, [0, 3]);
    const plainAb = await create({}, null);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    await expect(create()).rejects.toMatchObject({ status: 400, code: 'campaign_input' });
    await run(id, 'ab_decide');
    expect(await state(id)).toMatchObject({ state: 'released', decided_by: 'auto' });
    for (const other of [plainAb, await create({ abTest: undefined })]) {
      expect(await state(other)).toBeUndefined();
      expect((await recipients(other)).every((r) => r.status === 'pending')).toBe(true);
      await run(other, 'initial');
      expect((await campaign(other)).status).toBe('sent');
    }
  });

  it('keeps the hold-out in a draft while the switch is on, and one request id makes one campaign', async () => {
    const draft = { name: 'Hold draft', channel: 'whatsapp' as const, templateId: tpl.a, variables: varsA, audience: { type: 'all' as const }, abTest: { ...versionB, holdout: half } };
    const { id } = await saveCampaignDraft(scope, draft);
    expect((await loadCampaignDraft(scope, id))?.abTest?.holdout).toEqual(half);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    expect(await loadCampaignDraft(scope, id)).not.toHaveProperty('abTest');
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const clientRequestId = randomUUID();
    const first = await create({ clientRequestId });
    expect(await create({ clientRequestId })).toBe(first);
    expect(await all('SELECT state FROM broadcast_ab_holdouts WHERE broadcast_id=$1', [first])).toEqual([{ state: 'sampling' }]);
  });
});

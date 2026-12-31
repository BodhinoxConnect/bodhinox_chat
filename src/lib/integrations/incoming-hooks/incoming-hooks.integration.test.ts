// Incoming webhook links on PostgreSQL with the constrained roles: post -> receipt and job -> contact, template or
// flow, with the Meta send mocked at engineSendTemplate. Also consent, no blind re-send, and tenancy through the
// real settings routes.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as LIST, POST as CREATE } from '@/app/api/account/incoming-hooks/route';
import { DELETE, PATCH } from '@/app/api/account/incoming-hooks/[id]/route';
import { GET as RECEIPTS } from '@/app/api/account/incoming-hooks/[id]/receipts/route';
import { POST as RENEW } from '@/app/api/account/incoming-hooks/[id]/regenerate/route';
import { POST as TEST } from '@/app/api/account/incoming-hooks/test/route';
import { POST as HOOK } from '@/app/api/hooks/in/[token]/route';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withJobScope } from '@/lib/jobs/scope';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { callRoute } from '@/test/tenancy/request-scope';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { handleIncomingHookJob } from './job';
import { hashHookToken } from './token';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/automations/meta-send', async (original) => ({
  ...(await original<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: vi.fn(),
}));

const send = vi.mocked(engineSendTemplate);
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const phone = () => `+9198${randomInt(10_000_000, 99_999_999)}`;
const BASE = 'https://crm.tenancy.test/api/account/incoming-hooks';
let a: TenantFixture, b: TenantFixture;

/** A settings call as a signed-in member. */
async function api(user: FixtureUser, handler: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>, method: string, id = '', body?: unknown) {
  const request = await signedRequest(user, method, id ? `${BASE}/${id}` : BASE, body);
  return callRoute<{ id: string }>(handler, request, { id });
}

/** Settings calls are limited per member, so a late test can act as the owner. */
async function makeHook(over: Record<string, unknown> = {}, t = a, user = t.users.admin) {
  const res = await api(user, CREATE, 'POST', '', { name: 'Leads', action: 'save_contact', mapping: { phone: 'phone', name: 'name', email: 'email', consent: { path: 'ok' }, dedupe: 'lead_id' }, ...over });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { id: body.hook.id as string, token: (body.url as string).split('/').pop()! };
}
const template = (name: string, extra: Record<string, unknown> = {}) => ({
  action: 'send_template', template_name: name, template_language: 'en',
  mapping: { phone: 'phone', name: 'name', consent: { path: 'ok' }, variables: { 1: 'name', 2: 'total' } }, ...extra,
});
const post = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  HOOK(new Request(`https://crm.tenancy.test/api/hooks/in/${token}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }),
    { params: Promise.resolve({ token }) });
/** Posts and returns the new receipt's id. */
async function posted(token: string, body: unknown) {
  const res = await post(token, body);
  expect(res.status).toBe(202);
  return (await res.json()).id as string;
}
const run = (receiptId: string, t = a, lastAttempt = false) =>
  withJobScope({ accountId: t.accountId, role: 'owner' }, () => handleIncomingHookJob(t.accountId, { receiptId }, lastAttempt));
const receipt = async (id: string) => (await q('SELECT status,reason,fields,contact_id FROM incoming_hook_receipts WHERE id=$1', [id]))[0];
const jobs = (id: string) => q("SELECT id,tenant_id,payload FROM jobs WHERE dedupe_key=$1", [`hook-in:${id}`]);
const contactOf = async (id: string) => (await q('SELECT c.* FROM contacts c JOIN incoming_hook_receipts r ON r.contact_id=c.id WHERE r.id=$1', [id]))[0];

const ready = Boolean(fixtureDatabaseUrls());

describe.skipIf(!ready)('incoming webhook links on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
    vi.stubEnv('APP_URL', 'https://crm.tenancy.test');
    ({ a, b } = await createTenantPair({ label: 'hooks' }));
    for (const t of [a, b]) {
      await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"api_access":true}','{}','test','t@example.invalid')`, [t.accountId]);
      await q(`INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES
        ($1,$2,$3,'Hi {{1}}, total {{2}}','APPROVED','Utility','en'),($1,$2,$4,'Offer for {{1}}','APPROVED','Marketing','en')`,
      [t.accountId, t.users.owner.userId, t === a ? 'lead_update' : 'only_in_b', t === a ? 'lead_promo' : 'promo_in_b']);
    }
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue({ whatsapp_message_id: 'wamid.test' } as never);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  it('is never subject to the workspace\'s list of allowed addresses (v1.4-s)', async () => {
    const hook = await makeHook();
    await q(`INSERT INTO account_ip_allowlist(account_id,enabled,apply_to_api_keys,entries) VALUES($1,true,true,'[{"range":"203.0.113.0/24","label":""}]')`, [a.accountId]);
    vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
    try {
      expect((await post(hook.token, { phone: phone(), name: 'Asha', ok: true, lead_id: 'ip-1' }, { 'x-real-ip': '198.51.100.9' })).status).toBe(202);
    } finally {
      vi.stubEnv('IP_ALLOWLIST_ENABLED', '');
      vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', '');
      await q('DELETE FROM account_ip_allowlist WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM incoming_hooks WHERE id=$1', [hook.id]);
    }
  });

  it('saves a new contact with its custom field, once, and clears the mapped values', async () => {
    const hook = await makeHook({ mapping: { phone: 'phone', name: 'name', email: 'email', custom_fields: [{ field_id: a.ids.custom_fields, path: 'city' }] } });
    const number = phone();
    const id = await posted(hook.token, { phone: number, name: 'Asha', email: 'asha@example.invalid', city: 'Pune', secret_note: 'never stored' });
    expect(await jobs(id)).toEqual([expect.objectContaining({ tenant_id: a.accountId, payload: { receiptId: id } })]);
    expect(JSON.stringify(await receipt(id))).not.toContain('never stored');
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'done', reason: null, fields: null });
    const contact = await contactOf(id);
    expect(contact).toMatchObject({ name: 'Asha', email: 'asha@example.invalid', account_id: a.accountId, opted_in_at: null });
    expect(await q('SELECT value FROM contact_custom_values WHERE contact_id=$1', [contact.id])).toEqual([{ value: 'Pune' }]);
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'done' });
  });

  it('saves the other custom fields when one was deleted and one has the wrong type', async () => {
    const field = async (type: string) => (await q<{ id: string }>('INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,$4) RETURNING id',
      [a.accountId, a.users.owner.userId, `f_${randomUUID()}`, type]))[0].id;
    const [gone, age, city] = [await field('text'), await field('number'), await field('text')];
    const hook = await makeHook({ mapping: { phone: 'phone', custom_fields: [{ field_id: gone, path: 'x' }, { field_id: age, path: 'age' }, { field_id: city, path: 'city' }] } });
    await q('DELETE FROM custom_fields WHERE id=$1', [gone]);
    const id = await posted(hook.token, { phone: phone(), x: 'lost', age: 'not a number', city: 'Pune' });
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'done', reason: 'fields_skipped' });
    expect(await q('SELECT custom_field_id, value FROM contact_custom_values WHERE contact_id=$1', [(await contactOf(id)).id]))
      .toEqual([{ custom_field_id: city, value: 'Pune' }]);
  });

  it('takes a failed post again under the same key, once, and never after a send was tried', async () => {
    const hook = await makeHook(template('lead_update'));
    const key = { 'idempotency-key': 'again' };
    const body = { phone: phone(), name: 'Replay' };
    const id = (await (await post(hook.token, body, key)).json()).id;
    await q("UPDATE incoming_hooks SET template_name='was_deleted' WHERE id=$1", [hook.id]);
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'failed', reason: 'template_not_found' });
    await q("UPDATE incoming_hooks SET template_name='lead_update' WHERE id=$1", [hook.id]);
    const repeats = await Promise.all([post(hook.token, body, key), post(hook.token, body, key)].map(async (r) => (await r).json()));
    expect(repeats.filter((r) => r.duplicate)).toHaveLength(1);
    expect(repeats.filter((r) => r.id === id)).toHaveLength(1);
    expect(await q("SELECT 1 FROM jobs WHERE payload->>'receiptId'=$1", [id])).toHaveLength(2);
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    send.mockRejectedValueOnce(Object.assign(Object.create(MetaApiError.prototype), { message: 'refused', httpStatus: 400 }));
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
    expect(await (await post(hook.token, body, key)).json()).toEqual({ received: true, duplicate: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('records a job that fails on its last attempt, and leaves an earlier attempt to retry', async () => {
    const hook = await makeHook();
    const id = await posted(hook.token, { phone: phone() });
    // Values the job cannot read (no custom or variables): every attempt throws.
    await q(`UPDATE incoming_hook_receipts SET fields='{"phone":"+919800000001"}' WHERE id=$1`, [id]);
    await expect(run(id)).rejects.toThrow();
    expect(await receipt(id)).toMatchObject({ status: 'received', reason: null });
    await expect(run(id, a, true)).rejects.toThrow();
    expect(await receipt(id)).toMatchObject({ status: 'failed', reason: 'internal_error', fields: null });
  });

  it('fills only what is blank on a contact that already exists', async () => {
    const hook = await makeHook();
    const number = phone();
    const [known] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Set by staff') RETURNING id", [a.accountId, a.users.owner.userId, number]);
    const id = await posted(hook.token, { phone: number, name: 'From the form', email: 'new@example.invalid' });
    await run(id);
    expect(await contactOf(id)).toMatchObject({ id: known.id, name: 'Set by staff', email: 'new@example.invalid' });
    const again = await posted(hook.token, { phone: number, email: 'other@example.invalid' });
    await run(again);
    expect(await contactOf(again)).toMatchObject({ id: known.id, email: 'new@example.invalid' });
  });

  it('counts the same Idempotency-Key or the same duplicate-check value once; a post without a phone claims neither', async () => {
    const hook = await makeHook();
    const body = { phone: phone(), name: 'Once' };
    expect((await post(hook.token, { name: 'No phone', lead_id: 'L1' }, { 'idempotency-key': 'k1' })).status).toBe(422);
    const results = [];
    for (const [extra, key] of [[{}, 'k1'], [{}, 'k1'], [{ lead_id: 'L1' }, ''], [{ lead_id: 'L1' }, '']] as const)
      results.push(await (await post(hook.token, { ...body, ...extra }, key ? { 'idempotency-key': key } : {})).json());
    expect(results.map((r) => Boolean(r.duplicate))).toEqual([false, true, false, true]);
    const rows = await q('SELECT status,reason FROM incoming_hook_receipts WHERE hook_id=$1 ORDER BY received_at', [hook.id]);
    expect(rows).toEqual([{ status: 'skipped', reason: 'no_phone' }, { status: 'received', reason: null }, { status: 'received', reason: null }]);
    const queued = await q("SELECT 1 FROM jobs WHERE type='hooks.incoming' AND payload->>'receiptId' IN (SELECT id::text FROM incoming_hook_receipts WHERE hook_id=$1)", [hook.id]);
    expect(queued).toHaveLength(2);
  });

  it('sends a utility template once with the mapped values, also when the job runs again', async () => {
    const hook = await makeHook(template('lead_update'));
    const id = await posted(hook.token, { phone: phone(), name: 'Ravi' });
    await run(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ accountId: a.accountId, templateName: 'lead_update', language: 'en', params: ['Ravi', '-'], bodyValuesOnly: true });
    // As after a crash between the send and the receipt: the accepted intent settles it.
    await q("UPDATE incoming_hook_receipts SET status='received', settled_at=NULL WHERE id=$1", [id]);
    await run(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await receipt(id)).toMatchObject({ status: 'done', fields: null });
  });

  it('sends marketing only with consent, and records the opt-in with its source', async () => {
    const hook = await makeHook(template('lead_promo'));
    const without = await posted(hook.token, { phone: phone(), name: 'Nila', ok: 'no' });
    await run(without);
    expect(await receipt(without)).toMatchObject({ status: 'skipped', reason: 'no_marketing_consent' });
    expect(send).not.toHaveBeenCalled();
    const withYes = await posted(hook.token, { phone: phone(), name: 'Nila', ok: 'Yes' });
    await run(withYes);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ params: ['Nila'] });
    const contact = await contactOf(withYes);
    expect(contact).toMatchObject({ opt_in_source: 'api' });
    expect(contact.opted_in_at).toBeTruthy();
    expect(await q('SELECT source FROM contact_consent_events WHERE contact_id=$1', [contact.id])).toEqual([{ source: 'api' }]);
  });

  it('never messages an opted-out or blocked contact, and never undoes the opt-out', async () => {
    const hook = await makeHook(template('lead_update'));
    for (const [column, reason] of [['opted_out_at', 'contact_opted_out'], ['blocked_at', 'contact_blocked']]) {
      const number = phone();
      await q(`INSERT INTO contacts(account_id,user_id,phone,name,${column}) VALUES($1,$2,$3,'Stop',now())`, [a.accountId, a.users.owner.userId, number]);
      const id = await posted(hook.token, { phone: number, ok: true });
      await run(id);
      expect(await receipt(id)).toMatchObject({ status: 'skipped', reason });
      const contact = await contactOf(id);
      expect(contact[column]).toBeTruthy();
      expect(contact.opted_in_at).toBeNull();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('holds an unclear send for review and sends again only when an admin says so', async () => {
    const hook = await makeHook(template('lead_update'));
    const unclear = async () => {
      const id = await posted(hook.token, { phone: phone(), name: 'Unclear' });
      send.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(id)).rejects.toThrow(UncertainDispatchError);
      expect(await receipt(id)).toMatchObject({ status: 'needs_review', reason: 'outcome_unknown', fields: expect.objectContaining({ name: 'Unclear' }) });
      const [intent] = await q<{ id: string; status: string }>('SELECT id,status FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:hook:${id}`]);
      expect(intent.status).toBe('unknown');
      return { id, intent: intent.id };
    };
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };

    const first = await unclear();
    await expect(run(first.id)).rejects.toThrow(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(1);
    await resolveNeedsReview(admin, first.intent, 'send_again');
    await run(first.id);
    await run(first.id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await receipt(first.id)).toMatchObject({ status: 'done', fields: null });

    // "Send again" after the kept values were cleared: says why nothing went out.
    const late = await unclear();
    await q('UPDATE incoming_hook_receipts SET fields=NULL WHERE id=$1', [late.id]);
    await resolveNeedsReview(admin, late.intent, 'send_again');
    await run(late.id);
    expect(await receipt(late.id)).toMatchObject({ status: 'skipped', reason: 'values_expired' });
    expect(send).toHaveBeenCalledTimes(3);

    const second = await unclear();
    await resolveNeedsReview(admin, second.intent, 'was_sent');
    const log = await (await api(a.users.admin, RECEIPTS, 'GET', hook.id)).json();
    expect(log.receipts.find((r: { id: string }) => r.id === second.id)).toMatchObject({ status: 'done', reason: null });
    expect(JSON.stringify(log)).not.toContain('Unclear');
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('records a refusal by WhatsApp as failed', async () => {
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    const hook = await makeHook(template('lead_update'));
    const id = await posted(hook.token, { phone: phone() });
    const refusal = Object.assign(Object.create(MetaApiError.prototype), { message: 'refused', httpStatus: 400 });
    send.mockRejectedValueOnce(refusal);
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'failed', reason: 'provider_rejected', fields: null });
    await run(id);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('starts one flow run for a new lead, and none when the flow is off', async () => {
    const [flow] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,trigger_type,status,entry_node_id,channel_scope)
      VALUES($1,$2,'Lead flow','keyword','active','start','whatsapp') RETURNING id`, [a.accountId, a.users.owner.userId]);
    await q("INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,'start','start','{\"next_node_key\":\"end\"}'),($1,$2,'end','end','{}')", [a.accountId, flow.id]);
    const hook = await makeHook({ action: 'start_flow', flow_id: flow.id });
    const id = await posted(hook.token, { phone: phone(), name: 'Flow lead' });
    await run(id);
    expect(await receipt(id)).toMatchObject({ status: 'done', reason: null });
    const contact = await contactOf(id);
    const runs = () => q('SELECT r.id FROM flow_runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.contact_id=$1 AND c.whatsapp_config_id=$2', [contact.id, a.whatsappConfigId]);
    expect(await runs()).toHaveLength(1);
    await run(id);
    expect(await runs()).toHaveLength(1);
    // As after a crash between the start and the receipt, with the run still going and then over.
    for (const status of ['active', 'completed']) {
      await q('UPDATE flow_runs SET status=$2 WHERE contact_id=$1', [contact.id, status]);
      await q("UPDATE incoming_hook_receipts SET status='received', fields=$2 WHERE id=$1", [id, JSON.stringify({ phone: `+${String(contact.phone).replace('+', '')}`, name: null, email: null, variables: [], custom: {} })]);
      await run(id);
      expect(await receipt(id)).toMatchObject({ status: 'done', reason: null });
      expect(await runs()).toHaveLength(1);
    }

    // A05: the same lead again, kept out by the flow's entry limit (it holds for a flow on a published version).
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true');
    await q(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'keyword','{}','start','{"entry_limit":24}','whatsapp',
        '[{"node_key":"start","node_type":"start","config":{"next_node_key":"end"}},{"node_key":"end","node_type":"end","config":{}}]',$3) RETURNING id)
      UPDATE flows SET published_version_id=(SELECT id FROM v) WHERE id=$2`, [a.accountId, flow.id, a.users.owner.userId]);
    const lead = `+${String(contact.phone).replace('+', '')}`;
    for (const expected of [{ status: 'done', reason: null }, { status: 'skipped', reason: 'flow_entry_limit' }]) {
      const repeat = await posted(hook.token, { phone: lead });
      await run(repeat);
      expect(await receipt(repeat)).toMatchObject(expected);
    }
    expect(await runs()).toHaveLength(2);

    await q("UPDATE flows SET status='draft' WHERE id=$1", [flow.id]);
    const off = await posted(hook.token, { phone: phone() });
    await run(off);
    expect(await receipt(off)).toMatchObject({ status: 'skipped', reason: 'flow_unavailable' });
  });

  it('does nothing once the link, the plan or the switch is off', async () => {
    const hook = await makeHook(template('lead_update'));
    const [disabled, locked, off] = [await posted(hook.token, { phone: phone() }), await posted(hook.token, { phone: phone() }), await posted(hook.token, { phone: phone() })];
    vi.stubEnv('INCOMING_HOOKS_ENABLED', '');
    await run(off);
    expect((await post(hook.token, { phone: phone() })).status).toBe(404);
    vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
    await q(`UPDATE account_entitlement_overrides SET features='{"api_access":false}' WHERE account_id=$1`, [a.accountId]);
    await run(locked);
    await q(`UPDATE account_entitlement_overrides SET features='{"api_access":true}' WHERE account_id=$1`, [a.accountId]);
    expect((await api(a.users.admin, PATCH, 'PATCH', hook.id, { enabled: false })).status).toBe(200);
    await run(disabled);
    expect((await post(hook.token, { phone: phone() })).status).toBe(404);
    expect((await Promise.all([disabled, locked, off].map(receipt))).map((r) => [r.status, r.reason]))
      .toEqual([['skipped', 'hook_disabled'], ['skipped', 'plan_locked'], ['skipped', 'switched_off']]);
    expect(send).not.toHaveBeenCalled();
  });

  it('claims and sends nothing while the workspace is suspended, but still saves the contact', async () => {
    const hook = await makeHook(template('lead_update'), a, a.users.owner), save = await makeHook({}, a, a.users.owner);
    const [held, saved] = [await posted(hook.token, { phone: phone(), name: 'Held' }), await posted(save.token, { phone: phone(), name: 'Kept' })];
    const status = async (value: string) => q(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'basic',$2)
      ON CONFLICT (account_id) DO UPDATE SET status=EXCLUDED.status`, [a.accountId, value]);
    const [was] = await q<{ status: string }>('SELECT status FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
    await status('suspended');
    try {
      await run(held);
      await run(saved);
      const dry = await api(a.users.owner, TEST, 'POST', 'test', { config: { name: 'Dry', ...template('lead_update') }, sample: { phone: phone(), name: 'Dry' } });
      expect(await dry.json()).toMatchObject({ would: 'skip', reason: 'workspace_suspended' });
    } finally {
      await status(was?.status ?? 'active');
    }
    expect(await receipt(held)).toMatchObject({ status: 'skipped', reason: 'workspace_suspended', fields: null });
    expect(await receipt(saved)).toMatchObject({ status: 'done' });
    expect((await contactOf(held)).name).toBe('Held');
    expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:hook:${held}`])).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('an edit that waits for another edit keeps it: a link turned off meanwhile stays off', async () => {
    const hook = await makeHook({}, a, a.users.owner);
    const other = await fixtureOwnerPool().connect();
    let edit: Promise<Response> | undefined;
    try {
      await other.query('BEGIN');
      await other.query('UPDATE incoming_hooks SET enabled=false WHERE id=$1', [hook.id]);
      edit = api(a.users.owner, PATCH, 'PATCH', hook.id, { name: 'Renamed' });
      // Until the edit waits on the row the other transaction holds.
      await vi.waitFor(async () => expect(await q(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%incoming_hooks%'`)).not.toEqual([]),
        { timeout: 10_000, interval: 50 });
      await other.query('COMMIT');
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
    expect((await edit!).status).toBe(200);
    expect(await q('SELECT name, enabled FROM incoming_hooks WHERE id=$1', [hook.id])).toEqual([{ name: 'Renamed', enabled: false }]);
  });

  it('says when the plan has no room for another contact', async () => {
    const hook = await makeHook();
    const id = await posted(hook.token, { phone: phone() });
    await q(`UPDATE account_entitlement_overrides SET limits='{"contacts":1}' WHERE account_id=$1`, [a.accountId]);
    await run(id);
    await q(`UPDATE account_entitlement_overrides SET limits='{}' WHERE account_id=$1`, [a.accountId]);
    expect(await receipt(id)).toMatchObject({ status: 'failed', reason: 'contact_limit' });
  });

  it('answers a dry run without writing, queueing or sending', async () => {
    const snapshot = async () => q(`SELECT (SELECT count(*) FROM contacts WHERE account_id=$1) c, (SELECT count(*) FROM jobs WHERE tenant_id=$1) j,
      (SELECT count(*) FROM incoming_hook_receipts WHERE account_id=$1) r, (SELECT count(*) FROM incoming_hooks WHERE account_id=$1) h,
      (SELECT count(*) FROM conversations WHERE account_id=$1) v`, [a.accountId]);
    const before = await snapshot();
    const dry = async (config: object, sample: object) =>
      (await api(a.users.admin, TEST, 'POST', 'test', { config: { name: 'Dry', ...config }, sample })).json();
    expect(await dry(template('lead_promo'), { phone: '+919812345678', name: 'Asha' })).toMatchObject({ phone: '+919812345678', would: 'skip', reason: 'no_marketing_consent' });
    expect(await dry(template('lead_update'), { phone: '+919812345678', name: 'Asha' })).toMatchObject({ would: 'send_template', reason: null, variables: ['Asha', '-'] });
    expect(await dry(template('lead_update'), {})).toMatchObject({ would: 'skip', reason: 'no_phone' });
    expect(await snapshot()).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps another workspace and lower roles out of the settings', async () => {
    const hook = await makeHook();
    await posted(hook.token, { phone: phone() });
    const outsider = b.users.admin;
    expect((await (await api(outsider, LIST, 'GET')).json()).hooks).toEqual([]);
    for (const [handler, method, body] of [[PATCH, 'PATCH', { name: 'Taken' }], [DELETE, 'DELETE', undefined], [RENEW, 'POST', undefined], [RECEIPTS, 'GET', undefined]] as const)
      expect((await api(outsider, handler, method, hook.id, body)).status).toBe(404);
    expect((await api(a.users.agent, LIST, 'GET')).status).toBe(403);
    expect((await api(a.users.agent, CREATE, 'POST', '', { name: 'x' })).status).toBe(403);

    for (const [config, code] of [
      [template('only_in_b'), 'template_not_found'], [{ action: 'start_flow', flow_id: b.ids.flows }, 'flow_not_found'],
      [template('lead_update', { whatsapp_config_id: b.whatsappConfigId }), 'number_not_found'],
      [{ mapping: { phone: 'p', custom_fields: [{ field_id: b.ids.custom_fields, path: 'x' }] } }, 'field_not_found'],
    ] as const) {
      const res = await api(a.users.admin, PATCH, 'PATCH', hook.id, config);
      expect([res.status, (await res.json()).code]).toEqual([422, code]);
    }
    expect((await q('SELECT name,action FROM incoming_hooks WHERE id=$1', [hook.id]))[0]).toEqual({ name: 'Leads', action: 'save_contact' });

    const listed = await (await api(a.users.admin, LIST, 'GET')).text();
    expect(listed).not.toContain(hook.token);
    expect(listed).not.toContain(hashHookToken(hook.token));
  });

  it('sends and starts nothing when a row points at another workspace', async () => {
    const t = await makeHook(template('lead_update'));
    const first = await posted(t.token, { phone: phone() });
    await q("UPDATE incoming_hooks SET template_name='only_in_b' WHERE id=$1", [t.id]);
    await run(first);
    expect(await receipt(first)).toMatchObject({ status: 'failed', reason: 'template_not_found' });
    // The receipt of A named in a job of B does nothing.
    const second = await posted(t.token, { phone: phone() });
    await run(second, b);
    expect(await receipt(second)).toMatchObject({ status: 'received' });
    expect(send).not.toHaveBeenCalled();
  });

  it('renews the address: the old one stops at once', async () => {
    const hook = await makeHook();
    const next = (await (await api(a.users.admin, RENEW, 'POST', hook.id)).json()).url.split('/').pop();
    expect((await post(hook.token, { phone: phone() })).status).toBe(404);
    expect((await post(next, { phone: phone() })).status).toBe(202);
    expect((await api(a.users.admin, DELETE, 'DELETE', hook.id)).status).toBe(200);
    expect((await post(next, { phone: phone() })).status).toBe(404);
    const audit = await q('SELECT action,metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at', [a.accountId, hook.id]);
    expect(audit).toEqual(['created', 'token_regenerated', 'deleted'].map((x) => ({ action: `incoming_hook.${x}`, metadata: {} })));
  });

  it('allows 20 links, also when two admins add at once', async () => {
    const existing = Number((await q<{ n: string }>('SELECT count(*) n FROM incoming_hooks WHERE account_id=$1', [b.accountId]))[0].n);
    await q(`INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping)
      SELECT $1, 'Bulk ' || i, md5($2 || i) || md5(i || $2), 'bhk_bulk0000', 'save_contact', '{"phone":"p"}' FROM generate_series(1,$3::int) i`, [b.accountId, randomUUID(), 19 - existing]);
    const add = () => api(b.users.admin, CREATE, 'POST', '', { name: 'Last', action: 'save_contact', mapping: { phone: 'p' } });
    const results = await Promise.all([add(), add()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('holds at the database: forced RLS, no secret columns for the app role, worker-only lookup', async () => {
    const hook = await makeHook();
    expect(await q("SELECT relname FROM pg_class WHERE relname IN ('incoming_hooks','incoming_hook_receipts') AND relrowsecurity AND relforcerowsecurity")).toHaveLength(2);
    const asApp = <T>(user: FixtureUser, sql: string) => withTenant(user.context, (tx) => tx.$queryRawUnsafe<T[]>(sql), getPrisma());
    await expect(asApp(a.users.owner, 'SELECT token_hash FROM incoming_hooks')).rejects.toThrow(/permission denied/);
    await expect(asApp(a.users.owner, 'SELECT fields FROM incoming_hook_receipts')).rejects.toThrow(/permission denied/);
    await expect(asApp(a.users.owner, "SELECT * FROM resolve_incoming_hook('x')")).rejects.toThrow(/permission denied/);
    expect(await asApp(b.users.owner, `SELECT id FROM incoming_hooks WHERE id='${hook.id}'`)).toEqual([]);
    expect(await asApp(a.users.agent, `UPDATE incoming_hooks SET enabled=false WHERE id='${hook.id}' RETURNING id`)).toEqual([]);
    await expect(asApp(a.users.agent, `INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping)
      VALUES('${a.accountId}','x','${'a'.repeat(64)}','bhk_abcdefgh','save_contact','{"phone":"p"}') RETURNING id`)).rejects.toThrow(/row-level security/);
    const lookup = (hash: string) => getWorkerPrisma().$queryRaw<unknown[]>`SELECT * FROM resolve_incoming_hook(${hash})`;
    expect(await lookup(hashHookToken(hook.token))).toHaveLength(1);
    expect(await lookup('f'.repeat(64))).toEqual([]);
    await q('UPDATE incoming_hooks SET enabled=false WHERE id=$1', [hook.id]);
    expect(await lookup(hashHookToken(hook.token))).toEqual([]);
  });
});

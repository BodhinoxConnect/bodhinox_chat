// S7a on PostgreSQL, through the real session, membership and row rules: opt in, opt out, block and unblock for many contacts.
// Every changed contact gets its consent event and timeline row, a customer's own STOP is never cleared, another workspace is
// never touched, a wrong count changes nothing, and thousands of contacts take several short transactions.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair }
  from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { applyConsentAllChannels } from './channel-consent';
import { applyConsentKeyword } from './consent';
import { importContactBatch } from './import';
import { mergeContacts } from './merge';
import { setWhatsAppConsent } from './whatsapp-consent';
import { CHAT_DELETE_JOB, requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let n = 0;
const phone = () => `+9192${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('bulk opt-in and block', { timeout: 180_000 }, () => {
  let pair: TenantPair;

  async function bulk(user: FixtureUser, type: string, scope: unknown, expected: number) {
    const { POST } = await import('@/app/api/contacts/bulk/route');
    const response = await callRoute(POST, await signedRequest(user, 'POST', '/api/contacts/bulk', { scope, action: { type }, expected }));
    return { status: response.status, body: await response.json() };
  }
  /** A contact; `set` is fixed SQL written by this test. */
  const contact = async (tenant: 'a' | 'b' = 'a', set = '') => {
    const { accountId, users } = pair[tenant];
    const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id",
      [accountId, users.owner.userId, phone()]);
    if (set) await q(`UPDATE contacts SET ${set} WHERE id=$1`, [id]);
    return id;
  };
  const state = async (id: string) => (await q(`SELECT opted_out_at IS NOT NULL AS out, opted_in_at IS NOT NULL AS "in", blocked_at IS NOT NULL AS blocked,
    opt_out_source FROM contacts WHERE id=$1`, [id]))[0];
  const events = async (id: string, source = 'bulk') => (await q<{ line: string }>(`SELECT channel||' '||state||' '||(actor_user_id IS NOT NULL) AS line
    FROM contact_consent_events WHERE contact_id=$1 AND source=$2 ORDER BY created_at`, [id, source])).map((r) => r.line);
  const timeline = async (id: string) => q('SELECT kind, actor_id::text, detail FROM contact_activity WHERE contact_id=$1 ORDER BY created_at', [id]);

  beforeAll(async () => { pair = await createTenantPair({ label: 'bulk-consent' }); });
  beforeEach(() => vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('switched off, the four actions answer like an unknown one and change nothing', async () => {
    vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', '');
    const id = await contact();
    const unknown = await bulk(pair.a.users.agent, 'no_such_action', { contactIds: [id] }, 1);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/^Invalid /);
    for (const type of ['opt_in', 'opt_out', 'block', 'unblock'])
      expect(await bulk(pair.a.users.agent, type, { contactIds: [id] }, 1)).toEqual({ status: 400, body: { error: expect.stringMatching(/^Invalid /) } });
    expect(await state(id)).toMatchObject({ out: false, in: false, blocked: false });
  });

  it('opts out and in with one consent event and one timeline row per changed contact, and audit rows at the start and the end', async () => {
    const { agent } = pair.a.users;
    const ids = [await contact(), await contact()];
    expect(await bulk(agent, 'opt_out', { contactIds: ids }, 2)).toEqual({ status: 200, body: { matched: 2, changed: 2 } });
    // Again: nothing left to change, no second event.
    expect((await bulk(agent, 'opt_out', { contactIds: ids }, 2)).body).toEqual({ matched: 2, changed: 0 });
    expect((await bulk(agent, 'opt_in', { contactIds: ids }, 2)).body).toEqual({ matched: 2, changed: 2, kept_opted_out: 0 });
    for (const id of ids) {
      expect(await state(id)).toMatchObject({ out: false, in: true, opt_out_source: null });
      expect(await events(id)).toEqual(['whatsapp opted_out true', 'whatsapp opted_in true']);
      expect(await timeline(id)).toEqual(['opted_out', 'opted_in'].map((s) => ({ kind: 'consent_changed', actor_id: agent.userId, detail: { channel: 'whatsapp', state: s } })));
    }
    const audit = await q("SELECT user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND action='contacts.bulk_consent' ORDER BY created_at", [pair.a.accountId]);
    expect(audit).toHaveLength(3);
    expect(audit[2]).toEqual({ user_id: agent.userId, metadata: { change: 'opt_in', matched: 2 } });
    const done = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='contacts.bulk_consent_done' ORDER BY created_at", [pair.a.accountId]);
    expect(done.map((row) => row.metadata)).toEqual([
      { change: 'opt_out', matched: 2, changed: 2, complete: true }, { change: 'opt_out', matched: 2, changed: 0, complete: true },
      { change: 'opt_in', matched: 2, changed: 2, kept_opted_out: 0, complete: true }]);
  });

  it('an opt-in keeps everyone opted out whose opt-out no member recorded', async () => {
    const said = await contact('a', "opted_out_at=now(), opt_out_source='keyword'");
    const flow = await contact('a', 'opted_out_at=now()');
    const file = await contact('a', "opted_out_at=now(), opt_out_source='import'");
    const member = await contact('a', "opted_out_at=now(), opt_out_source='agent', opt_out_by_member_at=now()");
    expect((await bulk(pair.a.users.agent, 'opt_in', { contactIds: [said, flow, file, member] }, 4)).body).toEqual({ matched: 4, changed: 1, kept_opted_out: 3 });
    for (const id of [said, flow, file]) {
      expect(await state(id)).toMatchObject({ out: true, in: false });
      expect(await events(id)).toEqual([]);
    }
    expect(await state(member)).toMatchObject({ out: false, in: true });
  });

  describe("a member's opt-out, then the customer's own STOP", () => {
    const optIn = async (id: string) => (await bulk(pair.a.users.agent, 'opt_in', { contactIds: [id] }, 1)).body;
    const KEPT = { matched: 1, changed: 0, kept_opted_out: 1 }, CLEARED = { matched: 1, changed: 1, kept_opted_out: 0 };
    /** Opted out by a member two hours ago, with the switch on. */
    const optedOut = () => contact('a', "opted_out_at=now()-interval '2 hours', opt_out_source='agent', opt_out_by_member_at=now()-interval '2 hours'");
    /** The same before this release: whether a STOP came after it, nobody can tell. */
    const before = () => contact('a', "opted_out_at=now()-interval '2 hours', opt_out_source='agent'");
    const wrote = async (id: string, age: string, hidden = false) => {
      const { accountId, users, whatsappConfigId } = pair.a;
      // Somebody else's chat: this agent does not see it once visibility is limited.
      const [{ id: chat }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id)
        VALUES($1,$2,$3,$4,$2) RETURNING id`, [accountId, users.owner.userId, id, whatsappConfigId]);
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at,hidden_at,hidden_by)
        VALUES($1,$2,'customer','text','STOP',$3,now()-$4::interval,${hidden ? 'now(),$5::uuid' : 'NULL,NULL'})`, [accountId, chat, `wamid.bulk.${id}`, age, ...(hidden ? [users.owner.userId] : [])]);
    };

    it('clears it when nobody wrote since, also when they wrote before it', async () => {
      expect(await optIn(await optedOut())).toEqual(CLEARED);
      const earlier = await optedOut();
      await wrote(earlier, '3 hours');
      expect(await optIn(earlier)).toEqual(CLEARED);
    });

    it('never clears one from before this release, or made while the switch was off', async () => {
      const { accountId, users } = pair.a;
      const member = { accountId, userId: users.agent.userId, role: 'agent' as const };
      expect(await optIn(await before())).toEqual(KEPT);
      const [off, on] = [await contact(), await contact()];
      vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', '');
      await setWhatsAppConsent(member, off, 'opted_out');
      vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', 'true');
      await setWhatsAppConsent(member, on, 'opted_out');
      expect(await optIn(off)).toEqual(KEPT);
      expect(await optIn(on)).toEqual(CLEARED);
      // A server without this release knows no mark: what it writes over a marked opt-out does not count as marked.
      const again = await optedOut();
      await q("UPDATE contacts SET opted_out_at=NULL, opt_out_source=NULL WHERE id=$1", [again]);
      await q("UPDATE contacts SET opted_out_at=now(), opt_out_source='agent' WHERE id=$1", [again]);
      expect(await optIn(again)).toEqual(KEPT);
    });

    it('keeps one a file repeats, with its time and source; a file that says nothing about it changes nothing', async () => {
      const { agent: member } = pair.a.users;
      const [listed, silent] = [await optedOut(), await optedOut()];
      const digits = async (id: string) => (await q<{ p: string }>('SELECT phone_normalized AS p FROM contacts WHERE id=$1', [id]))[0].p;
      const out = async (id: string) => (await q('SELECT opted_out_at, opt_out_source FROM contacts WHERE id=$1', [id]))[0];
      const first = await out(listed);
      const rows = [{ phone: await digits(listed), optedOutAt: new Date().toISOString() }, { phone: await digits(silent), name: 'Asha Rao' }];
      expect(await importContactBatch(member.context, { rows, updateExisting: true })).toMatchObject({ updated: 2 });
      // The same file again has nothing left to change.
      expect(await importContactBatch(member.context, { rows, updateExisting: true })).toMatchObject({ updated: 0 });
      expect(await out(listed)).toEqual(first);
      expect(await optIn(listed)).toEqual(KEPT);
      expect(await optIn(silent)).toEqual(CLEARED);
    });

    it.each(['clear', 'delete'] as const)('a STOP an older worker received stays known when its chat goes (%s)', async (action) => {
      const { accountId, users } = pair.a;
      const id = await optedOut();
      // The older worker stored the message and left the contact as it was.
      await wrote(id, '1 hour');
      const [{ id: chat }] = await q<{ id: string }>('SELECT id FROM conversations WHERE contact_id=$1', [id]);
      await requestChatDelete({ accountId, userId: users.admin.userId, role: 'admin' }, chat, action);
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'conversationId'=$3", [accountId, CHAT_DELETE_JOB, chat]);
      await runChatDelete(accountId, job.payload, job.id);
      expect(await q('SELECT 1 FROM messages WHERE conversation_id=$1', [chat])).toEqual([]);
      expect(await optIn(id)).toEqual(KEPT);
      // A chat without a message after the opt-out takes nothing away.
      const quiet = await optedOut();
      await wrote(quiet, '3 hours');
      const [{ id: other }] = await q<{ id: string }>('SELECT id FROM conversations WHERE contact_id=$1', [quiet]);
      await requestChatDelete({ accountId, userId: users.admin.userId, role: 'admin' }, other, action);
      const [next] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'conversationId'=$3", [accountId, CHAT_DELETE_JOB, other]);
      await runChatDelete(accountId, next.payload, next.id);
      expect(await optIn(quiet)).toEqual(CLEARED);
      await q('DELETE FROM jobs WHERE tenant_id=$1 AND type=$2', [accountId, CHAT_DELETE_JOB]);
    });

    it('a STOP on WhatsApp makes it theirs', async () => {
      const id = await optedOut();
      await applyConsentKeyword(databaseAdmin({ accountId: pair.a.accountId, role: 'owner' }), pair.a.accountId, id);
      expect(await state(id)).toMatchObject({ out: true, opt_out_source: 'keyword' });
      expect(await optIn(id)).toEqual(KEPT);
    });

    it('so does a STOP that counts on every channel, on either one', async () => {
      for (const origin of ['whatsapp', 'instagram', 'messenger'] as const) {
        const id = await optedOut();
        await q('UPDATE contacts SET instagram_opted_out_at=now(), messenger_opted_out_at=now() WHERE id=$1', [id]);
        expect(await applyConsentAllChannels(pair.a.accountId, id, 'opted_out', origin)).toBe(true);
        expect(await optIn(id)).toEqual(KEPT);
      }
    });

    it('one from before this release, known only by its message, is kept: also in a chat this member cannot see, and hidden', async () => {
      await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
        ON CONFLICT(account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [pair.a.accountId]);
      vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
      const id = await optedOut();
      await wrote(id, '1 hour', true);
      expect(await optIn(id)).toEqual(KEPT);
      expect(await state(id)).toMatchObject({ out: true, in: false });
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [pair.a.accountId]);
    });

    it('a message in the same second counts as written after it', async () => {
      const id = await optedOut();
      await wrote(id, '1 hour');
      await q(`UPDATE contacts SET opted_out_at=(SELECT date_trunc('second', m.created_at)+interval '900 milliseconds' FROM messages m WHERE m.message_id=$2) WHERE id=$1`,
        [id, `wamid.bulk.${id}`]);
      await q("UPDATE messages SET created_at=date_trunc('second', created_at) WHERE message_id=$1", [`wamid.bulk.${id}`]);
      expect(await optIn(id)).toEqual(KEPT);
    });

    it('a merge keeps the STOP of either contact', async () => {
      const actor = { accountId: pair.a.accountId, userId: pair.a.users.admin.userId, role: 'admin' as const };
      const merge = async (keep: string, merged: string) => {
        await q("UPDATE contacts SET phone='' WHERE id=$1", [keep]);
        await mergeContacts(actor, keep, merged);
        return keep;
      };
      const stopped = () => contact('a', "opted_out_at=now(), opt_out_source='keyword'");
      const flow = () => contact('a', 'opted_out_at=now()');
      expect(await optIn(await merge(await optedOut(), await stopped()))).toEqual(KEPT);
      expect(await optIn(await merge(await optedOut(), await flow()))).toEqual(KEPT);
      expect(await optIn(await merge(await stopped(), await optedOut()))).toEqual(KEPT);
      expect(await optIn(await merge(await optedOut(), await optedOut()))).toEqual(CLEARED);
      expect(await optIn(await merge(await contact(), await optedOut()))).toEqual(CLEARED);
      expect(await optIn(await merge(await optedOut(), await contact()))).toEqual(CLEARED);
      for (const [keep, merged] of [[before, optedOut], [optedOut, before], [contact, before]])
        expect(await optIn(await merge(await keep(), await merged()))).toEqual(KEPT);
      // Both by a member, and the STOP (known only by its message) is older than the kept contact's opt-out.
      const late = await contact('a', "opted_out_at=now(), opt_out_source='agent', opt_out_by_member_at=now()"), early = await optedOut();
      await wrote(early, '1 hour');
      expect(await optIn(await merge(late, early))).toEqual(KEPT);
    });
  });

  it('a run that fails midway keeps its finished batches and audits what it really changed', async () => {
    const { accountId, users } = pair.a;
    const rows = await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,phone,name,company) SELECT $1,$2,'+9196'||lpad(i::text,8,'0'),'Half','Half'
      FROM generate_series(1,2001) i RETURNING id::text`, [accountId, users.owner.userId]);
    const last = rows.map((row) => row.id).sort().at(-1)!;
    await q(`CREATE FUNCTION bulk_consent_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bulk consent test'; END $$`);
    await q(`CREATE TRIGGER bulk_consent_test_fail BEFORE UPDATE ON contacts FOR EACH ROW WHEN (OLD.id='${last}') EXECUTE FUNCTION bulk_consent_test_fail()`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await bulk(users.agent, 'block', { search: 'Half' }, 2001)).status).toBe(500);
    } finally {
      await q('DROP TRIGGER bulk_consent_test_fail ON contacts');
      await q('DROP FUNCTION bulk_consent_test_fail()');
      vi.restoreAllMocks();
    }
    const [{ metadata }] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='contacts.bulk_consent_done' ORDER BY created_at DESC LIMIT 1", [accountId]);
    expect(metadata).toEqual({ change: 'block', matched: 2001, changed: 2000, complete: false });
    expect((await bulk(users.agent, 'block', { search: 'Half' }, 2001)).body).toEqual({ matched: 2001, changed: 1 });
    await q("DELETE FROM contacts WHERE account_id=$1 AND company='Half'", [accountId]);
  });

  it('a finished run is answered as finished, also when its last audit row fails', async () => {
    const id = await contact();
    await q(`CREATE FUNCTION bulk_consent_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bulk consent test'; END $$`);
    await q(`CREATE TRIGGER bulk_consent_test_audit BEFORE INSERT ON audit_logs FOR EACH ROW
      WHEN (NEW.action='contacts.bulk_consent_done' AND NEW.account_id='${pair.a.accountId}') EXECUTE FUNCTION bulk_consent_test_audit()`);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await bulk(pair.a.users.agent, 'block', { contactIds: [id] }, 1)).toMatchObject({ status: 200, body: { matched: 1, changed: 1 } });
      expect(logged).toHaveBeenCalledWith('[bulk-consent] the end of a finished run was not audited');
    } finally {
      await q('DROP TRIGGER bulk_consent_test_audit ON audit_logs');
      await q('DROP FUNCTION bulk_consent_test_audit()');
      vi.restoreAllMocks();
    }
  });

  it('blocks and unblocks like the contact page: consent stays, a waiting automation run ends', async () => {
    const { agent, owner } = pair.a.users;
    const id = await contact('a', "opted_out_at=now(), opt_out_source='keyword'");
    const [{ id: automation }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Wait','new_contact_created') RETURNING id`,
      [pair.a.accountId, owner.userId]);
    const [{ id: log }] = await q<{ id: string }>(`INSERT INTO automation_logs(account_id,user_id,automation_id,contact_id,trigger_event,status)
      VALUES($1,$2,$3,$4,'new_contact_created','partial') RETURNING id`, [pair.a.accountId, owner.userId, automation, id]);
    await q(`INSERT INTO automation_pending_executions(account_id,user_id,automation_id,contact_id,log_id,next_step_position,run_at,status)
      VALUES($1,$2,$3,$4,$5,1,now()+interval '1 day','pending')`, [pair.a.accountId, owner.userId, automation, id, log]);
    expect((await bulk(agent, 'block', { contactIds: [id] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(id)).toMatchObject({ blocked: true, out: true, opt_out_source: 'keyword' });
    expect(await q('SELECT status FROM automation_pending_executions WHERE contact_id=$1', [id])).toEqual([{ status: 'expired' }]);
    expect((await bulk(agent, 'unblock', { contactIds: [id] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(id)).toMatchObject({ blocked: false, out: true });
    expect((await timeline(id)).map((r) => r.kind)).toEqual(['blocked', 'unblocked']);
    expect(await events(id)).toEqual([]);
  });

  it('a count that changed, a viewer and another workspace change nothing', async () => {
    const mine = await contact(), theirs = await contact('b');
    expect(await bulk(pair.a.users.agent, 'block', { contactIds: [mine] }, 2)).toMatchObject({ status: 409, body: { matched: 1 } });
    expect((await bulk(pair.a.users.viewer, 'block', { contactIds: [mine] }, 1)).status).toBe(403);
    expect(await bulk(pair.a.users.agent, 'block', { contactIds: [mine, theirs] }, 2)).toMatchObject({ status: 409, body: { matched: 1 } });
    expect((await bulk(pair.a.users.agent, 'opt_out', { contactIds: [mine, theirs] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(mine)).toMatchObject({ blocked: false, out: true });
    expect(await state(theirs)).toMatchObject({ blocked: false, out: false });
    expect(await events(theirs)).toEqual([]);
  });

  it('a masked member can use it on a whole view, and the answer holds counts only', async () => {
    const { agent, owner } = pair.b.users;
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.b.accountId, agent.userId]);
    const [{ total }] = await q<{ total: number }>('SELECT count(*)::int AS total FROM contacts WHERE account_id=$1', [owner.context.accountId]);
    const result = await bulk(agent, 'block', {}, total);
    expect(Object.keys(result.body)).toEqual(['matched', 'changed']);
    expect(result.body.matched).toBe(total);
  });

  it('BULK_CONSENT_ROWS contacts (5,000 unless set) keep one event each', async () => {
    const rows = Number(process.env.BULK_CONSENT_ROWS ?? 5_000);
    const { accountId, users } = pair.a;
    await q(`INSERT INTO contacts(account_id,user_id,phone,name,company) SELECT $1,$2,'+9193'||lpad(i::text,8,'0'),'Many','Load' FROM generate_series(1,$3::int) i`,
      [accountId, users.owner.userId, rows]);
    const [{ id: segment }] = await q<{ id: string }>(`INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,'Load',$3) RETURNING id`,
      [accountId, users.owner.userId, JSON.stringify({ conditions: [{ field: 'company', op: 'contains', value: 'Load' }] })]);
    for (const type of ['opt_out', 'opt_in', 'block']) {
      const started = Date.now();
      expect((await bulk(users.agent, type, { segmentId: segment }, rows)).body).toMatchObject({ matched: rows, changed: rows });
      if (process.env.BULK_CONSENT_ROWS) process.stderr.write(`${type}: ${rows} contacts in ${Date.now() - started} ms\n`);
    }
    const [counts] = await q(`SELECT count(*)::int AS events, count(DISTINCT e.created_at)::int AS batches FROM contact_consent_events e JOIN contacts c ON c.id=e.contact_id
      WHERE c.account_id=$1 AND c.company='Load' AND e.source='bulk' AND e.state='opted_out'`, [accountId]);
    expect(counts).toEqual({ events: rows, batches: Math.ceil(rows / 2_000) });
  });
});

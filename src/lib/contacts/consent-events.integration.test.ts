// v1.1-i on PostgreSQL, on the real app and worker roles: contact_consent_events.
// - Every path that changes consent today leaves exactly one row with how it happened; a repeat or a replay leaves none.
// - The history never costs a STOP: with the insert refused or failing, the opt-out is still saved.
// - Append-only for both roles, forced RLS, nothing crosses a workspace, erased with the contact, moved by a merge.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runActions } from '@/lib/flows/nodes/actions';
import type { FlowAction, FlowRunRow } from '@/lib/flows/types';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { ingestWebchatMessage, openSession } from '@/lib/webchat/ingest';
import { parsePageUrl } from '@/lib/webchat/page-url';
import { submitDetails } from '@/lib/webchat/prechat-submit';
import { visitorTokenHash } from '@/lib/webchat/visitor-token';
import { parseWidgetPatch, updateWidget } from '@/lib/webchat/widgets';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { bulkContactAction } from './bulk';
import { applyConsentAllChannels, applyInstagramConsent } from './channel-consent';
import { listContactConsentEvents, readConsentPolicy, saveConsentPolicy } from './consent-events';
import { DEFAULT_WHATSAPP_CONSENT_SETTINGS, loadWhatsAppConsentSettings, saveWhatsAppConsentSettings } from './consent-settings';
import { importContactBatch } from './import';
import { setInstagramConsentByMember } from './instagram-member-consent';
import { mergeContacts } from './merge';
import { setWhatsAppConsent as setConsent } from './whatsapp-consent';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture, n = 0;
const phone = () => `9180${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;
const contact = async (t: TenantFixture, columns: Record<string, unknown> = {}) => {
  const all = { account_id: t.accountId, user_id: t.users.owner.userId, phone: phone(), name: 'Consent', ...columns };
  const names = Object.keys(all);
  return (await q<{ id: string }>(`INSERT INTO contacts(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
};
const agentOf = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.agent.userId, role: 'agent' as const });
const setWhatsAppConsent = (contactId: string, state: Parameters<typeof setConsent>[2]) => setConsent(agentOf(a), contactId, state);
const events = (contactId: string) => q<Record<string, string | null>>(
  'SELECT channel, kind, state, source, policy_version, actor_user_id FROM contact_consent_events WHERE contact_id=$1 ORDER BY created_at, id', [contactId]);
const short = async (contactId: string) => (await events(contactId)).map((e) => `${e.channel} ${e.kind} ${e.state} ${e.source}`);
const row = async (contactId: string) => (await q('SELECT * FROM contacts WHERE id=$1', [contactId]))[0];
let igAccount = '';
const onInstagram = async (contactId: string) => {
  igAccount ||= (await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
    VALUES($1,$2,'shop','test-only',$3,$4) RETURNING id`, [a.accountId, `17${Date.now()}`, ['instagram_business_basic'], a.users.owner.userId]))[0].id;
  await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)",
    [a.accountId, contactId, igAccount, `${Date.now()}${++n}`]);
  return contactId;
};
const asWorker = <T>(t: TenantFixture, work: Parameters<typeof withTenant<T>>[1]) => withTenant<T>({ accountId: t.accountId, role: 'owner' }, work, getWorkerPrisma());
const conversation = async (t: TenantFixture, contactId: string, channel = 'whatsapp') => (await q<{ id: string }>(
  'INSERT INTO conversations(account_id,user_id,contact_id,channel) VALUES($1,$2,$3,$4) RETURNING id', [t.accountId, t.users.owner.userId, contactId, channel]))[0].id;
async function inbound(t: TenantFixture, contactId: string, conversationId: string, text: string, replyId: string | null = null, ago = '0 seconds', parent: string | null = null): Promise<MessageActionsPayload> {
  const metaMessageId = `wamid.${randomUUID()}`, contentType = replyId ? 'interactive' : 'text';
  const [{ id }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id,created_at,reply_to_message_id)
    VALUES($1,$2,'customer',$3,$4,$5,$6,now()-$7::interval,$8) RETURNING id`, [t.accountId, conversationId, contentType, text, metaMessageId, replyId, ago, parent]);
  return { kind: 'message', accountId: t.accountId, userId: t.users.owner.userId, conversationId, contactId, messageId: id, metaMessageId, interactiveReplyId: replyId,
    contentType, contentText: text, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false };
}

describe.skipIf(!databases)('consent history on PostgreSQL (v1.1-i)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    ({ a, b } = await createTenantPair({ label: 'consent-v2' }));
  });
  beforeEach(() => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in this test'); }));
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('one row for each real change', () => {
    it.each(['true', ''])('a WhatsApp STOP, then START, through the whole inbound job (switch %j)', async (value) => {
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', value);
      const id = await contact(a), chat = await conversation(a, id);
      const stop = await inbound(a, id, chat, 'STOP');
      await processInboundActions(stop);
      await processInboundActions(stop);
      await processInboundActions(await inbound(a, id, chat, 'stop'));
      expect((await row(id)).opted_out_at).not.toBeNull();
      expect(await short(id)).toEqual(['whatsapp marketing opted_out keyword']);
      await processInboundActions(await inbound(a, id, chat, 'START'));
      expect(await short(id)).toEqual(['whatsapp marketing opted_out keyword', 'whatsapp marketing opted_in keyword']);
    });

    it('a member on WhatsApp and Instagram, with who did it', async () => {
      const id = await onInstagram(await contact(a));
      await setWhatsAppConsent(id, 'opted_out');
      await setWhatsAppConsent(id, 'opted_out');
      await setWhatsAppConsent(id, 'cleared');
      await setWhatsAppConsent(id, 'opted_in');
      expect(await short(id)).toEqual(['whatsapp marketing opted_out agent', 'whatsapp marketing unknown agent', 'whatsapp marketing opted_in agent']);
      expect((await events(id)).every((e) => e.actor_user_id === a.users.agent.userId)).toBe(true);
      await setInstagramConsentByMember(agentOf(a), id, 'opted_out');
      expect((await short(id)).slice(3)).toEqual(['instagram marketing opted_out agent']);
    });

    it('a member clearing a STOP is not shown as the older START', async () => {
      const id = await contact(a, { opted_in_at: new Date(), opt_in_source: 'keyword' });
      await setWhatsAppConsent(id, 'opted_out');
      await setWhatsAppConsent(id, 'cleared');
      expect((await short(id)).slice(1)).toEqual(['whatsapp marketing opted_out agent', 'whatsapp marketing opted_in agent']);
    });

    it('the Instagram words, and a STOP for every channel', async () => {
      const id = await contact(a);
      await applyInstagramConsent(a.accountId, id, 'opted_out');
      await applyInstagramConsent(a.accountId, id, 'opted_out');
      await applyInstagramConsent(a.accountId, id, 'opted_in');
      expect(await short(id)).toEqual(['instagram marketing opted_out keyword', 'instagram marketing opted_in keyword']);
      const both = await contact(a);
      await applyConsentAllChannels(a.accountId, both, 'opted_out', 'whatsapp');
      await applyConsentAllChannels(a.accountId, both, 'opted_out', 'whatsapp');
      expect((await short(both)).sort()).toEqual(['instagram marketing opted_out keyword', 'messenger marketing opted_out keyword', 'whatsapp marketing opted_out keyword']);
      // Messenger's part is shown only while Messenger is switched on.
      const shown = async () => (await listContactConsentEvents(a.users.viewer.context, both))!.map((event) => event.channel).sort();
      expect(await shown()).toEqual(['instagram', 'whatsapp']);
      vi.stubEnv('MESSENGER_ENABLED', 'true');
      expect(await shown()).toEqual(['instagram', 'messenger', 'whatsapp']);
      vi.unstubAllEnvs();
    });

    it('a change whose contact columns say it came from the API', async () => {
      const id = await contact(a);
      await asWorker(a, (tx) => tx.$executeRaw`UPDATE contacts SET opted_out_at=now(), opt_out_source='api' WHERE account_id=${a.accountId}::uuid AND id=${id}::uuid`);
      await asWorker(a, (tx) => tx.$executeRaw`UPDATE contacts SET opted_out_at=NULL, opt_out_source=NULL, opted_in_at=now(), opt_in_source='api'
        WHERE account_id=${a.accountId}::uuid AND id=${id}::uuid`);
      expect(await short(id)).toEqual(['whatsapp marketing opted_out api', 'whatsapp marketing opted_in api']);
    });

    it('a bulk Instagram unsubscribe', async () => {
      const id = await onInstagram(await contact(a));
      await bulkContactAction(a.users.admin.context, { scope: { contactIds: [id] }, action: { type: 'unsubscribe_instagram' }, expected: 1 });
      expect(await short(id)).toEqual(['instagram marketing opted_out bulk']);
    });

    it('an import, with the SMS column; an import never reverses an SMS opt-out', async () => {
      const yes = phone(), no = phone(), blank = phone();
      const rows = [{ phone: yes, smsConsent: ' Yes ' }, { phone: no, smsConsent: 'n', optedOutAt: '2026-11-01T00:00:00.000Z' }, { phone: blank, smsConsent: 'maybe' }];
      const idOf = async (p: string) => (await q<{ id: string }>('SELECT id FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, p]))[0].id;
      await importContactBatch(a.users.admin.context, { rows, updateExisting: true });
      await importContactBatch(a.users.admin.context, { rows, updateExisting: true });
      expect(await short(await idOf(yes))).toEqual(['sms marketing opted_in import']);
      expect((await short(await idOf(no))).sort()).toEqual(['sms marketing opted_out import', 'whatsapp marketing opted_out import']);
      expect(await short(await idOf(blank))).toEqual([]);
      await importContactBatch(a.users.admin.context, { rows: [{ phone: no, smsConsent: 'yes' }, { phone: yes, smsConsent: 'no' }], updateExisting: true });
      expect(await row(await idOf(no))).toMatchObject({ sms_opted_in_at: null, sms_opted_out_at: expect.any(Date) });
      expect((await row(await idOf(yes))).sms_opted_out_at).toEqual(expect.any(Date));
    });

    it('ignores the SMS column while the switch is off', async () => {
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
      const p = phone();
      await importContactBatch(a.users.admin.context, { rows: [{ phone: p, smsConsent: 'yes' }] });
      const [saved] = await q('SELECT id, sms_opted_in_at FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, p]);
      expect(saved.sms_opted_in_at).toBeNull();
      expect(await short(saved.id as string)).toEqual([]);
    });

    it('the website chat form: once per wording version, also when the contact comes after the consent', async () => {
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'v1.1-i test', 'ops@bodhinox.test') ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [a.accountId]);
      const [{ id: widgetId }] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
        [a.accountId, `C ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]);
      const w = { accountId: a.accountId, widgetId };
      const save = async (text: string) => {
        await withTenant(a.context, (tx) => updateWidget(tx, { accountId: a.accountId, userId: a.users.owner.userId }, widgetId, parseWidgetPatch({ prechat_form: {
          mode: 'before', fields: { name: 'optional', email: 'optional', phone: 'optional' }, questions: [],
          consent: { enabled: true, text, policy_url: null }, whatsapp_opt_in: { enabled: false, text: '' }, starters: [] } })));
        return (await q<{ v: string }>("SELECT prechat_form->'consent'->>'version' AS v FROM web_widgets WHERE id=$1", [widgetId]))[0].v;
      };
      const version = await save('I agree');
      const tokenHash = visitorTokenHash((await openSession({ ...w, tokenHash: null, page: parsePageUrl('https://shop.example.com/')!, referrerHost: null })).visitorToken!);
      await submitDetails({ ...w, tokenHash, body: { consent: true, consent_version: version } });
      await ingestWebchatMessage({ ...w, tokenHash, clientMessageId: randomUUID(), text: 'Hello' });
      await submitDetails({ ...w, tokenHash, body: { consent: true, consent_version: version } });
      const [{ contact_id: id }] = await q<{ contact_id: string }>('SELECT contact_id FROM web_visitors WHERE token_hash=$1', [tokenHash]);
      expect(await events(id)).toEqual([{ channel: 'web_chat', kind: 'privacy', state: 'opted_in', source: 'form', policy_version: String(version).slice(0, 40), actor_user_id: null }]);
      const next = await save('I agree to the new wording');
      await submitDetails({ ...w, tokenHash, body: { consent: true, consent_version: next } });
      expect(await events(id)).toHaveLength(2);
    });

    it('keeps the wording version on an opt-in only', async () => {
      await saveConsentPolicy(a.users.admin.context, { opt_out_blocks: 'marketing', policy_version: '2027-01' });
      const id = await contact(a);
      await setWhatsAppConsent(id, 'opted_out');
      await setWhatsAppConsent(id, 'opted_in');
      expect((await events(id)).map((e) => e.policy_version)).toEqual([null, '2027-01']);
    });
  });

  describe('the "Record consent" flow step', () => {
    /** The customer taps a message the bot sent `asked` ago; the runs below started 30 minutes ago. */
    const tap = async (id: string, chat: string, ago = '0 seconds', asked = '20 minutes') => {
      const [{ id: question }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
        VALUES($1,$2,'bot','interactive','May we write to you?',$3,now()-$4::interval) RETURNING id`, [a.accountId, chat, `wamid.${randomUUID()}`, asked]);
      return inbound(a, id, chat, 'Yes', 'yes', ago, question);
    };
    const step = async (id: string, chat: string | null, state: 'opted_in' | 'opted_out', channel: 'whatsapp' | 'instagram' = 'whatsapp') => {
      const [{ id: flow }] = await q<{ id: string }>("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Consent','manual') RETURNING id", [a.accountId, a.users.owner.userId]);
      const [run] = await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,started_at)
        VALUES($1,$2,$3,$4,$5,'active','act',now()-interval '30 minutes') RETURNING *`, [a.accountId, flow, a.users.owner.userId, id, chat]);
      const result = await runActions({ db: databaseAdmin({ accountId: a.accountId, role: 'owner' }), run: run as unknown as FlowRunRow, nodeKey: 'act', channel,
        flowName: 'Consent', interpolate: async (t) => t }, [{ type: 'set_channel_consent', channel: 'whatsapp', state } as FlowAction]);
      await q("UPDATE flow_runs SET status='completed' WHERE id=$1", [run.id]);
      return result.skipped.map((s) => s.reason);
    };

    it("records the customer's own tap, once", async () => {
      const id = await contact(a, { opted_out_at: new Date(Date.now() - 3_600_000), opt_out_source: 'keyword' }), chat = await conversation(a, id);
      await tap(id, chat);
      expect(await step(id, chat, 'opted_in')).toEqual([]);
      expect(await step(id, chat, 'opted_in')).toEqual([]);
      expect(await row(id)).toMatchObject({ opted_out_at: null, opt_out_source: null, opted_in_at: expect.any(Date), opt_in_source: null });
      expect((await short(id)).slice(1)).toEqual(['whatsapp marketing opted_in flow']);
    });

    it('never opts in without a fresh tap as the newest message', async () => {
      const id = await contact(a, { opted_out_at: new Date(), opt_out_source: 'keyword' }), chat = await conversation(a, id);
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      await tap(id, chat, '16 minutes');
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      await tap(id, chat, '2 minutes');
      await inbound(a, id, chat, 'STOP', null, '1 minute');
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      // Another contact's tap proves nothing about this one.
      const other = await contact(a), otherChat = await conversation(a, other);
      await tap(other, otherChat);
      expect(await step(id, otherChat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      expect((await row(id)).opted_out_at).not.toBeNull();
    });

    it('never takes the tap that started the flow, or one on an older message, as consent', async () => {
      const id = await contact(a, { opted_out_at: new Date(), opt_out_source: 'keyword' }), chat = await conversation(a, id);
      // A campaign button: its message is not in the chat's messages.
      await inbound(a, id, chat, 'Shop now', 'shop');
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      // A template button, or an older question: sent before this run started.
      await tap(id, chat, '0 seconds', '31 minutes');
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      expect((await row(id)).opted_out_at).not.toBeNull();
    });

    it('never undoes an opt-out saved after the tap', async () => {
      const id = await contact(a), chat = await conversation(a, id);
      await tap(id, chat, '2 minutes');
      await setWhatsAppConsent(id, 'opted_out');
      expect(await step(id, chat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      expect((await row(id)).opted_out_at).not.toBeNull();
      // An import can carry an opt-out date older than the tap; it was still saved after it.
      const imported = await contact(a), importedChat = await conversation(a, imported);
      await tap(imported, importedChat, '2 minutes');
      await q("UPDATE contacts SET opted_out_at=now()-interval '1 day', opt_out_source='import' WHERE id=$1", [imported]);
      expect(await step(imported, importedChat, 'opted_in')).toEqual(['consent_needs_button_tap']);
      expect((await row(imported)).opted_out_at).not.toBeNull();
    });

    it("takes the bulk opt-in's mark off a member's opt-out, and keeps its time and source (S7a)", async () => {
      const at = new Date(Date.now() - 3_600_000);
      const id = await contact(a, { opted_out_at: at, opt_out_source: 'agent', opt_out_by_member_at: at }), chat = await conversation(a, id);
      expect(await step(id, chat, 'opted_out')).toEqual([]);
      expect(await row(id)).toMatchObject({ opted_out_at: at, opt_out_source: 'agent' });
      expect(await q('SELECT opt_out_by_member_at AS mark FROM contacts WHERE id=$1', [id])).toEqual([{ mark: null }]);
    });

    it('opts out without a tap, and does nothing off WhatsApp or with the switch off', async () => {
      const id = await contact(a), chat = await conversation(a, id);
      expect(await step(id, chat, 'opted_out', 'instagram')).toEqual(['consent_invalid']);
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
      expect(await step(id, chat, 'opted_out')).toEqual(['consent_unavailable']);
      expect(await short(id)).toEqual([]);
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
      expect(await step(id, chat, 'opted_out')).toEqual([]);
      expect(await short(id)).toEqual(['whatsapp marketing opted_out flow']);
    });
  });

  describe('the history never costs a STOP', () => {
    const stopAsApp = (id: string) => setWhatsAppConsent(id, 'opted_out');
    const stopAsWorker = (id: string) => applyInstagramConsent(a.accountId, id, 'opted_out');
    const saved = async (id: string) => { const r = await row(id); return [r.opted_out_at !== null, r.instagram_opted_out_at !== null]; };

    it('only the app and worker roles can write contacts, and both can insert history', async () => {
      const writers = await q<{ role: string; history: boolean }>(`
        SELECT r.rolname AS role, has_table_privilege(r.oid, 'contact_consent_events', 'INSERT') AND has_table_privilege(r.oid, 'contact_consent_events', 'SELECT') AS history
        FROM pg_roles r WHERE r.rolname LIKE 'bodhinox%' AND NOT r.rolsuper AND NOT r.rolbypassrls
          AND (has_any_column_privilege(r.oid, 'contacts', 'UPDATE') OR has_any_column_privilege(r.oid, 'contacts', 'INSERT'))`);
      expect(writers.map((w) => w.role)).toEqual(expect.arrayContaining(['bodhinox_app', 'bodhinox_worker']));
      expect(writers.filter((w) => !w.history)).toEqual([]);
      const owners = await q("SELECT proname FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.prosecdef AND p.prosrc ~* 'update\\s+(public\\.)?contacts\\M' AND NOT (r.rolsuper OR r.rolbypassrls)");
      expect(owners).toEqual([]);
    });

    it('keeps the opt-out when the insert is refused or fails', async () => {
      const first = await contact(a), second = await contact(a);
      await q('REVOKE INSERT ON contact_consent_events FROM bodhinox_app, bodhinox_worker');
      try {
        await stopAsApp(first);
        await stopAsWorker(first);
      } finally {
        await q('GRANT INSERT ON contact_consent_events TO bodhinox_app, bodhinox_worker');
      }
      expect(await saved(first)).toEqual([true, true]);
      expect(await events(first)).toEqual([]);
      await q("ALTER TABLE contact_consent_events ADD CONSTRAINT v11i_test_break CHECK (channel <> 'whatsapp') NOT VALID");
      try {
        await stopAsApp(second);
      } finally {
        await q('ALTER TABLE contact_consent_events DROP CONSTRAINT v11i_test_break');
      }
      expect((await saved(second))[0]).toBe(true);
      expect(await events(second)).toEqual([]);
    });

    it('treats a bad source or user setting as unknown', async () => {
      const id = await contact(a);
      await asWorker(a, async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.consent_source','nonsense',true), set_config('app.user_id','not-a-uuid',true)`;
        await tx.$executeRaw`UPDATE contacts SET instagram_opted_out_at=now() WHERE id=${id}::uuid`;
      });
      expect(await events(id)).toEqual([{ channel: 'instagram', kind: 'marketing', state: 'opted_out', source: 'system', policy_version: null, actor_user_id: null }]);
    });

    it('an edit that changes no consent leaves no row', async () => {
      const id = await contact(a);
      await q("UPDATE contacts SET name='New', opted_out_at=opted_out_at WHERE id=$1", [id]);
      expect(await events(id)).toEqual([]);
    });
  });

  describe('access', () => {
    it('is append-only for the app and the worker, and refuses another workspace', async () => {
      const id = await contact(a);
      await setWhatsAppConsent(id, 'opted_out');
      const app = <T>(work: Parameters<typeof withTenant<T>>[1]) => withTenant<T>(a.context, work);
      for (const run of [app, <T>(work: Parameters<typeof withTenant<T>>[1]) => asWorker<T>(a, work)]) {
        await expect(run((tx) => tx.$executeRaw`UPDATE contact_consent_events SET state='opted_in' WHERE contact_id=${id}::uuid`)).rejects.toThrow(/permission denied/);
        await expect(run((tx) => tx.$executeRaw`DELETE FROM contact_consent_events WHERE contact_id=${id}::uuid`)).rejects.toThrow(/permission denied/);
        await expect(run((tx) => tx.$executeRaw`INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source)
          VALUES(${b.accountId}::uuid,${id}::uuid,'sms','marketing','opted_in','system')`)).rejects.toThrow(/row-level security/);
      }
      expect(await events(id)).toHaveLength(1);
    });

    it('lists newest first for any member of the workspace only', async () => {
      const id = await contact(a);
      await setWhatsAppConsent(id, 'opted_out');
      await setWhatsAppConsent(id, 'opted_in');
      const listed = await listContactConsentEvents(a.users.viewer.context, id);
      expect(listed?.map((e) => e.state)).toEqual(['opted_in', 'opted_out']);
      expect(Object.keys(listed![0]).sort()).toEqual(['channel', 'created_at', 'id', 'kind', 'policy_version', 'source', 'state']);
      expect(await listContactConsentEvents(a.users.viewer.context, id, 1)).toHaveLength(1);
      expect(await listContactConsentEvents(b.context, id)).toBeNull();
      expect(await withTenant(b.context, (tx) => tx.$queryRaw`SELECT id FROM contact_consent_events WHERE contact_id=${id}::uuid`)).toEqual([]);
    });

    it('saves the policy as an admin only, beside the v1.1-h settings', async () => {
      const words = { ...DEFAULT_WHATSAPP_CONSENT_SETTINGS, opt_out_keywords: ['basta'], opt_out_reply: 'Bye.' };
      expect(await readConsentPolicy(b.users.viewer.context)).toEqual({ opt_out_blocks: 'marketing', policy_version: null });
      await saveWhatsAppConsentSettings(b.users.admin.context, words);
      const policy = { opt_out_blocks: 'all_automated' as const, policy_version: 'v3' };
      expect(await saveConsentPolicy(b.users.admin.context, policy)).toEqual(policy);
      expect(await loadWhatsAppConsentSettings(b.users.admin.context)).toEqual(words);
      await saveWhatsAppConsentSettings(b.users.admin.context, { ...words, opt_out_reply: 'Goodbye.' });
      expect(await readConsentPolicy(b.users.viewer.context)).toEqual(policy);
      await expect(saveConsentPolicy(b.users.agent.context, { opt_out_blocks: 'marketing', policy_version: null })).rejects.toThrow();
      expect(await readConsentPolicy(b.users.viewer.context)).toEqual(policy);
      expect(await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='consent_policy.updated'", [b.accountId]))
        .toEqual([{ user_id: b.users.admin.userId, metadata: policy }]);
      await q('DELETE FROM consent_settings WHERE account_id=$1', [b.accountId]);
    });
  });

  it('a merge keeps an SMS opt-out, the privacy consent and both histories', async () => {
    const keep = await contact(a, { sms_opted_in_at: new Date() });
    const merged = await contact(a, { phone: '', sms_opted_out_at: new Date(), privacy_consent_at: new Date(), privacy_policy_version: 'v9' });
    const actor = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    await mergeContacts(actor as Parameters<typeof mergeContacts>[0], keep, merged);
    expect(await row(keep)).toMatchObject({ sms_opted_out_at: expect.any(Date), privacy_consent_at: expect.any(Date), privacy_policy_version: 'v9' });
    const history = await short(keep);
    expect(history).toEqual(expect.arrayContaining(['sms marketing opted_in system', 'sms marketing opted_out system', 'all privacy opted_in system']));
    expect(await q('SELECT 1 FROM contacts WHERE id=$1', [merged])).toEqual([]);
  });

  it('a merge keeps the later of two SMS opt-outs, because the 90 days count from it', async () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    const keep = await contact(a, { sms_opted_out_at: ago(100) }), merged = await contact(a, { phone: '', sms_opted_out_at: ago(10) });
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' } as Parameters<typeof mergeContacts>[0], keep, merged);
    expect(((await row(keep)).sms_opted_out_at as Date).getTime()).toBeGreaterThan(ago(11).getTime());
  });

  it('erasure removes the history with the contact and counts it; another contact keeps its own', async () => {
    const gone = await contact(a), kept = await contact(a);
    for (const id of [gone, kept]) { await setWhatsAppConsent(id, 'opted_out'); await setWhatsAppConsent(id, 'opted_in'); }
    const counts = await runContactErasure(a.accountId, { contactId: gone, requestedBy: a.users.admin.userId });
    expect(counts?.consentEvents).toBe(2);
    expect(await events(gone)).toEqual([]);
    expect(await events(kept)).toHaveLength(2);
  });
});

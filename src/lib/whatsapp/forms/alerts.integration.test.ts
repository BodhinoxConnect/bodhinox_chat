// Backlog 186 on PostgreSQL with the app and worker roles: who is told about a form submission or a low rating, and how often.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import * as notify from '@/lib/inbox/notify';
import { notifyWebFormFilledTx } from '@/lib/web-forms/notice';
import { ingestInboundMessage } from '../ingest';
import { FORM_ALERT_HOURLY_CAP, getFormAlerts, notifyLowReviewTx, saveFormAlerts } from './alerts';
import { createFormSession } from './sessions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), admin = randomUUID(), agent = randomUUID(), colleague = randomUUID(), ownerB = randomUUID();
const users = [owner, admin, agent, colleague, ownerB];
const contact = randomUUID(), chat = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const asAgent = { accountId: A, userId: agent, role: 'agent' as const };
const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
const definition = JSON.stringify({ version: 1, screens: [{ id: 'MAIN', title: 'Rate', button_label: 'Send', fields: [
  { id: 'score', type: 'number', label: 'Score' }, { id: 'words', type: 'short_text', label: 'Why' }] }] });
let db: pg.Client;
let form = '', webForm = '';
const q = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) => (await db.query<T>(sql, values)).rows;
const worker = <T>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: A, role: 'owner' }, work, getWorkerPrisma());

async function submit(answers: Record<string, string>, metaMessageId = `wamid.${randomUUID()}`, formId = form) {
  const { flowToken } = await worker((tx) => createFormSession(tx, { accountId: A, formId, contactId: contact, conversationId: chat, flowRunId: null, nodeKey: null, ttlHours: 1 }));
  const send = () => ingestInboundMessage({ accountId: A, userId: owner, contactId: contact, conversationId: chat, metaMessageId, contentType: 'interactive',
    contentText: '[Form]', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false,
    wasConversationCreated: false, formReply: { flowToken, answers } });
  return { first: await send(), send };
}
const alerts = () => q<{ user_id: string; title: string; body: string; link: string; type: string }>(
  "SELECT user_id::text AS user_id, title, body, link, type FROM notifications WHERE account_id=$1 AND type='automation_notice' ORDER BY user_id", [A]);
const told = async () => (await alerts()).map((a) => a.user_id);
const save = (body: unknown) => saveFormAlerts(asAdmin, 'whatsapp', form, body);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('form alerts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Form alerts', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Alerts A',$2),($3,'Alerts B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')",
      [A, owner, admin, agent, colleague, B, ownerB]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Secret Name','15550004444')", [contact, A, owner]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5)', [chat, A, owner, contact, agent]);
    form = (await q<{ id: string }>("INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status,meta_flow_id) VALUES($1,$2,'Survey','SURVEY',$3::jsonb,'published','5550186') RETURNING id::text AS id",
      [A, owner, definition]))[0].id;
    webForm = (await q<{ id: string }>("INSERT INTO web_forms(account_id,public_key,name,definition) VALUES($1,$2,'Web survey',$3::jsonb) RETURNING id::text AS id",
      [A, randomUUID().replaceAll('-', '').slice(0, 12), definition]))[0].id;
    await q("INSERT INTO commerce_settings(account_id,currency) VALUES($1,'INR')", [A]);
  });
  beforeEach(async () => {
    vi.stubEnv('FORM_ALERTS_ENABLED', 'true');
    for (const table of ['notification_push_queue', 'notification_email_queue', 'notifications', 'notification_preferences', 'member_channel_scopes']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [A]);
    await q('UPDATE conversations SET spam_at=NULL, spam_reason=NULL, assigned_agent_id=$2 WHERE id=$1', [chat, agent]);
    await q('UPDATE account_memberships SET custom_role_id=NULL WHERE account_id=$1', [A]);
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    await q('UPDATE contacts SET blocked_at=NULL WHERE id=$1', [contact]);
    await q('UPDATE whatsapp_forms SET alert_on=false, alert_rating_field=NULL, alert_rating_max=NULL, system_kind=NULL WHERE id=$1', [form]);
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('tells nobody until an admin switches it on, and nobody while the server switch is off', async () => {
    await submit({ score: '1' });
    expect(await alerts()).toEqual([]);
    await save({ on: true, ratingField: 'score', ratingMax: 2 });
    vi.stubEnv('FORM_ALERTS_ENABLED', '');
    expect((await submit({ score: '1' })).first.inserted).toBe(true);
    expect(await alerts()).toEqual([]);
  });

  it('tells owner, admin and the assignee once per submission, also when Meta delivers it again, without a name or an answer', async () => {
    await save({ on: true, ratingField: null, ratingMax: null });
    const { send } = await submit({ score: '4', words: 'private words' });
    expect((await send()).inserted).toBe(false);
    const rows = await alerts();
    expect(rows.map((r) => r.user_id)).toEqual([owner, admin, agent].sort());
    expect(rows[0]).toMatchObject({ title: 'The form "Survey" was filled in', link: `/inbox?c=${chat}` });
    expect(JSON.stringify(rows)).not.toMatch(/private words|Secret Name|15550004444/);
    await submit({ score: '4' });
    expect(await alerts()).toHaveLength(6);
  });

  it('gives one alert for a low rating, instead of the submission alert, and none above the limit', async () => {
    await save({ on: true, ratingField: 'score', ratingMax: 2 });
    const { send } = await submit({ score: '2' });
    await send();
    const rows = await alerts();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.title))).toEqual(new Set(['Low rating in the form "Survey"']));
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    await save({ on: false, ratingField: 'score', ratingMax: 2 });
    await submit({ score: '3' });
    await submit({ words: 'no score' });
    expect(await alerts()).toEqual([]);
  });

  it('leaves out a member who may not see the chat, and follows each person\'s own setting', async () => {
    await save({ on: true, ratingField: null, ratingMax: null });
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agent]);
    await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'automation_notice',false,false,true)", [A, admin]);
    await submit({ score: '1' });
    expect(await told()).toEqual([owner]);
    expect(await q('SELECT user_id::text AS user_id, event FROM notification_push_queue WHERE account_id=$1', [A])).toEqual([{ user_id: admin, event: 'automation_notice' }]);
  });

  it('tells the person who has the chat only while their custom role has chats', async () => {
    await save({ on: true, ratingField: null, ratingMax: null });
    // As custom-role-store keeps them: the member's own row has the standing role, viewer without chats.
    for (const [chats, standing, expected] of [['agent', 'agent', [owner, admin, agent]], ['none', 'viewer', [owner, admin]]] as const) {
      const [role] = await q<{ id: string }>("INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,$2,'agent',$3::jsonb) RETURNING id::text AS id",
        [A, `Chats ${chats}`, JSON.stringify({ chats })]);
      await q('UPDATE account_memberships SET role=$3, custom_role_id=$4 WHERE account_id=$1 AND user_id=$2', [A, agent, standing, role.id]);
      await q('DELETE FROM notifications WHERE account_id=$1', [A]);
      await submit({ score: '1' });
      expect(await told()).toEqual([...expected].sort());
    }
    await q("UPDATE account_memberships SET role='agent', custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [A, agent]);
  });

  it('tells no other agent while agents see only their own chats, also not their team or for a chat nobody has', async () => {
    await save({ on: true, ratingField: null, ratingMax: null });
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned')", [A]);
    const [team] = await q<{ id: string }>("INSERT INTO teams(account_id,name) VALUES($1,'Alerts team') RETURNING id::text AS id", [A]);
    await q('INSERT INTO team_members(account_id,team_id,user_id,is_lead) VALUES($1,$2,$3,false),($1,$2,$4,true)', [A, team.id, agent, colleague]);
    await submit({ score: '1' });
    expect(await told()).toEqual([owner, admin, agent].sort());
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [chat, colleague]);
    await submit({ score: '1' });
    expect(await told()).toEqual([owner, admin, colleague].sort());
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [chat]);
    await submit({ score: '1' });
    expect(await told()).toEqual([owner, admin].sort());
  });

  it('stays quiet for a chat in Spam, a blocked contact and the app\'s own calendar form', async () => {
    await save({ on: true, ratingField: 'score', ratingMax: 5 });
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contact]);
    await submit({ score: '1' });
    await q('UPDATE contacts SET blocked_at=NULL WHERE id=$1', [contact]);
    await q('UPDATE conversations SET spam_at=now() WHERE id=$1', [chat]);
    await submit({ score: '1' });
    await q('UPDATE conversations SET spam_at=NULL WHERE id=$1', [chat]);
    await q("UPDATE whatsapp_forms SET system_kind='date_picker' WHERE id=$1", [form]);
    await submit({ score: '1' });
    expect(await alerts()).toEqual([]);
    expect(await getFormAlerts(asAdmin, 'whatsapp', form)).toBeNull();
  });

  it('stops at the hourly limit, and a flood of submissions does not use up the low rating alerts', async () => {
    await save({ on: true, ratingField: 'score', ratingMax: 2 });
    await q("INSERT INTO notifications(account_id,user_id,type,title,dedupe_key) SELECT $1,$2,'automation_notice','x','wa-form:' || n FROM generate_series(1,$3::int) n", [A, owner, FORM_ALERT_HOURLY_CAP]);
    await submit({ score: '5' });
    expect((await alerts()).filter((a) => a.title !== 'x')).toEqual([]);
    await submit({ score: '1' });
    expect((await alerts()).filter((a) => a.title !== 'x')).toHaveLength(3);
  });

  it('keeps the message when the alert fails', async () => {
    await save({ on: true, ratingField: null, ratingMax: null });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Only the form's own alert fails: the alert about the new message, which comes first, is none of it.
    const real = notify.createNotification;
    const failing = vi.spyOn(notify, 'createNotification').mockImplementation(async (tx, input) => {
      if (input.event === 'automation_notice') throw new Error('private words');
      return real(tx, input);
    });
    expect((await submit({ score: '1' })).first.inserted).toBe(true);
    expect(failing.mock.calls.filter(([, input]) => input.event === 'automation_notice')).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('[forms] alert not stored', { accountId: A, category: 'Error' });
    expect(await alerts()).toEqual([]);
    failing.mockRestore();
    log.mockRestore();
  });

  it('is saved by admins only, in the own workspace only, for a question that can be a rating, also on a published form', async () => {
    expect(await save({ on: true, ratingField: 'score', ratingMax: 3 })).toEqual({ on: true, ratingField: 'score', ratingMax: 3, fields: [{ id: 'score', label: 'Score' }] });
    for (const body of [null, {}, { on: 'yes' }, { on: true, ratingField: 'words', ratingMax: 1 }, { on: true, ratingField: 'score', ratingMax: null },
      { on: true, ratingField: 'score', ratingMax: 101 }, { on: true, ratingField: 'score', ratingMax: 1.5 }, { on: true, ratingField: null, ratingMax: 1 }]) expect(await save(body)).toBe('invalid');
    expect(await saveFormAlerts(asAgent, 'whatsapp', form, { on: false, ratingField: null, ratingMax: null }).catch(() => null)).toBeNull();
    for (const kind of ['whatsapp', 'web'] as const) {
      expect(await getFormAlerts(asB, kind, kind === 'web' ? webForm : form)).toBeNull();
      expect(await saveFormAlerts(asB, kind, kind === 'web' ? webForm : form, { on: false, ratingField: null, ratingMax: null })).toBeNull();
    }
    expect(await getFormAlerts(asAgent, 'whatsapp', form)).toMatchObject({ on: true, ratingMax: 3 });
  });

  it('lets a web form be switched off, tells about its low ratings, and alerts for every form as before while the server switch is off', async () => {
    const fill = (score: string, draftId = randomUUID()) => worker((tx) => notifyWebFormFilledTx(tx, A, { formId: webForm, formName: 'Web survey', draftId, answers: { score } }));
    expect(await getFormAlerts(asAdmin, 'web', webForm)).toMatchObject({ on: true, ratingField: null });
    await fill('9');
    expect((await alerts()).map((a) => a.title)).toEqual(Array(2).fill('The form "Web survey" was filled in'));
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    await saveFormAlerts(asAdmin, 'web', webForm, { on: false, ratingField: 'score', ratingMax: 6 });
    await fill('9');
    expect(await alerts()).toEqual([]);
    const draft = randomUUID();
    await fill('6', draft);
    await fill('6', draft);
    expect((await alerts()).map((a) => a.title)).toEqual(Array(2).fill('Low rating in the form "Web survey"'));
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    vi.stubEnv('FORM_ALERTS_ENABLED', '');
    await fill('9');
    expect(await alerts()).toHaveLength(2);
  });

  it('tells about a low rating of an order once per review, at or below the store\'s limit', async () => {
    const reviewId = randomUUID();
    const rate = (rating: number, id = reviewId) => worker((tx) => notifyLowReviewTx(tx, { accountId: A, conversationId: chat, contactId: contact, reviewId: id, rating }));
    await rate(1);
    expect(await alerts()).toEqual([]);
    await q('UPDATE commerce_settings SET low_review_alert_max=2 WHERE account_id=$1', [A]);
    await rate(3);
    expect(await alerts()).toEqual([]);
    await rate(2);
    await rate(1);
    expect(await told()).toEqual([owner, admin, agent].sort());
    vi.stubEnv('FORM_ALERTS_ENABLED', '');
    await rate(1, randomUUID());
    expect(await alerts()).toHaveLength(3);
  });
});

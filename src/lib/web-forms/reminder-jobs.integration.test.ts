// v2.4-f on PostgreSQL: the one "finish your form" reminder. Meta is never called: the engine sender is a fake.
//   - A linked open draft queues one job with the draft and gets exactly one reminder, also when two jobs run at once.
//   - Nothing for a finished draft, an anonymous draft (no job), a closed window (no intent), the switch off, an
//     opted-out contact, or an Instagram conversation that refuses before any intent.
//   - An unclear provider outcome is outcome_unknown and a re-run sends nothing; a draft saved recently is moved, not sent.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sends = vi.hoisted(() => ({ text: vi.fn(), ig: vi.fn(), auditUser: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: sends.text, engineSendTemplate: vi.fn(), engineSendInteractive: vi.fn() }));
vi.mock('@/lib/channels/sender', async (original) => ({
  ...(await original<typeof import('@/lib/channels/sender')>()), sendInstagramText: sends.ig,
}));
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()), resolveAuditUserId: sends.auditUser,
}));

import { appOrigin } from '@/lib/broadcasts/tracking';
import { disconnectDatabases } from '@/lib/db/prisma';
import type { FormDefinition } from '@/lib/whatsapp/forms/types';
import { inPublicFormTenant, loadLiveForm, openDraft, resolveLiveForm, saveStep, type LiveForm } from './drafts';
import { signFormRef } from './ref';
import { handleWebFormReminderJob } from './reminder-jobs';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);

const A = randomUUID(), owner = randomUUID(), number = randomUUID();
let igAccount = '';
let db: pg.Client;
let phone = 0;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const DEF: FormDefinition = {
  version: 1,
  screens: [
    { id: 'ONE', title: 'One', button_label: 'Next', fields: [{ id: 'name', type: 'short_text', label: 'Name', required: true }] },
    { id: 'TWO', title: 'Two', button_label: 'Send', fields: [{ id: 'city', type: 'short_text', label: 'City' }] },
  ],
};
const LATER = () => new Date(Date.now() + 61 * 60_000);

async function liveForm(reminder = true): Promise<LiveForm> {
  const publicKey = randomBytes(6).toString('hex');
  await q(`INSERT INTO web_forms(account_id,public_key,name,definition,status,reminder_enabled,reminder_after_minutes,reminder_text)
    VALUES($1,$2,'Signup',$3::jsonb,'live',$4,60,'Please finish your form')`, [A, publicKey, JSON.stringify(DEF), reminder]);
  const ref = (await resolveLiveForm(publicKey))!;
  return (await inPublicFormTenant(A, (tx) => loadLiveForm(tx, ref)))!;
}
/** A contact with a WhatsApp chat whose last customer message is `ago` old (open window by default). */
async function person({ ago = '1 minute', channel = 'whatsapp' } = {}) {
  const [{ id: contactId }] = await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id`,
    [A, owner, `+14158${String(++phone).padStart(6, '0')}`]);
  const ig = channel === 'instagram';
  const [{ id: conversationId }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,instagram_account_id,channel)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text AS id`, [A, owner, contactId, ig ? null : number, ig ? igAccount : null, channel]);
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
    VALUES($1,$2,'customer','text','hi', now() - $3::interval)`, [A, conversationId, ago]);
  return { contactId, conversationId };
}
/** Opens the contact's draft from a personal link and saves step 1; returns the draft id. */
async function linkedDraft(f: LiveForm, who: { contactId: string; conversationId: string }) {
  const ref = signFormRef({ formId: f.formId, ...who });
  await inPublicFormTenant(A, (tx) => openDraft(tx, f, { ref }));
  await inPublicFormTenant(A, (tx) => saveStep(tx, f, { ref }, 0, { name: 'Asha' }, false));
  const [{ id }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1 AND contact_id=$2', [f.formId, who.contactId]);
  return id;
}
const draft = (id: string) => q<{ reminder_status: string | null; reminder_reason: string | null }>(
  'SELECT reminder_status, reminder_reason FROM web_form_drafts WHERE id=$1', [id]).then((rows) => rows[0]);
const intents = (id: string) => q<{ status: string }>('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2',
  [A, `${A}:web_form_reminder:${id}`]);
const run = (id: string, now = LATER()) => handleWebFormReminderJob(A, { draftId: id }, now);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('web form reminders on PostgreSQL (v2.4-f)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1, $2, 'Forms', 'test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Forms',$2)", [A, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [A]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, owner]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, A, owner, `pn-${A}`]);
    [{ id: igAccount }] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
      VALUES($1,$2,$3,'synthetic',$4) RETURNING id::text AS id`, [A, randomUUID().replace(/\D/g, ''), `wf_${A.slice(0, 8)}`, owner]);
  });

  beforeEach(() => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    sends.text.mockReset().mockResolvedValue({ messageId: 'wamid.test' });
    sends.auditUser.mockReset().mockResolvedValue(owner);
    sends.ig.mockReset().mockRejectedValue(new Error('Instagram must not be called'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('queues one job with a linked draft and sends exactly one reminder, also when two jobs run at once', async () => {
    const f = await liveForm();
    const who = await person();
    const id = await linkedDraft(f, who);
    expect(await q('SELECT dedupe_key FROM jobs WHERE type=$1 AND payload->>$2=$3', ['web_forms.reminder', 'draftId', id]))
      .toEqual([{ dedupe_key: `web_form_reminder:${id}` }]);
    expect(await draft(id)).toEqual({ reminder_status: 'queued', reminder_reason: null });
    const results = await Promise.all([run(id), run(id)]);
    expect(results).toContain('sent');
    expect(sends.text).toHaveBeenCalledTimes(1);
    const [call] = sends.text.mock.calls[0] as [{ conversationId: string; contactId: string; text: string }];
    expect(call).toMatchObject({ conversationId: who.conversationId, contactId: who.contactId });
    // The link uses the origin the code reads (appOrigin: APP_URL, which CI sets to http://localhost:3000).
    expect(call.text).toMatch(/^Please finish your form\nhttps?:\/\/[^/\n]+\/f\/[a-z0-9]{12}\?r=/);
    expect(call.text.startsWith(`Please finish your form\n${appOrigin()}/f/`)).toBe(true);
    expect(await draft(id)).toEqual({ reminder_status: 'sent', reminder_reason: null });
    expect(await intents(id)).toEqual([{ status: 'accepted' }]);
    // A re-run is decided by the accepted intent: it reports sent and sends nothing.
    expect(await run(id)).toBe('sent');
    expect(sends.text).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for a finished draft and queues nothing for an anonymous one', async () => {
    const f = await liveForm();
    const who = await person();
    const id = await linkedDraft(f, who);
    await inPublicFormTenant(A, (tx) => saveStep(tx, f, { ref: signFormRef({ formId: f.formId, ...who }) }, 1, { city: 'Pune' }, true));
    expect(await run(id)).toBe('finished');
    expect(await draft(id)).toEqual({ reminder_status: 'skipped', reminder_reason: 'finished' });
    const anon = await inPublicFormTenant(A, (tx) => openDraft(tx, f, {}));
    expect(anon?.token).toBeTruthy();
    expect(await q(`SELECT count(*)::int AS n FROM jobs j JOIN web_form_drafts d ON d.id::text = j.payload->>'draftId'
      WHERE j.type='web_forms.reminder' AND d.contact_id IS NULL`)).toEqual([{ n: 0 }]);
    expect(await q("SELECT count(*)::int AS n FROM web_form_drafts WHERE form_id=$1 AND contact_id IS NULL AND reminder_status IS NOT NULL", [f.formId]))
      .toEqual([{ n: 0 }]);
    expect(sends.text).not.toHaveBeenCalled();
  });

  it('queues no second reminder for a contact who finished the form or already had one, and keeps it on an expired draft', async () => {
    const f = await liveForm();
    const who = await person();
    const ref = signFormRef({ formId: f.formId, ...who });
    const first = await linkedDraft(f, who);
    // Expired: restarted on the same row, so its reminder history stays.
    await q("UPDATE web_form_drafts SET expires_at = now() - interval '1 minute' WHERE id=$1", [first]);
    expect(await inPublicFormTenant(A, (tx) => openDraft(tx, f, { ref }))).toMatchObject({ step: 0, created: false });
    expect(await q('SELECT id::text AS id, reminder_status FROM web_form_drafts WHERE form_id=$1', [f.formId]))
      .toEqual([{ id: first, reminder_status: 'queued' }]);
    await inPublicFormTenant(A, (tx) => saveStep(tx, f, { ref }, 0, { name: 'Asha' }, false));
    await inPublicFormTenant(A, (tx) => saveStep(tx, f, { ref }, 1, { city: 'Pune' }, true));
    // The link (or the one inside a reminder) opened again after finishing: a fresh draft, no reminder.
    expect(await inPublicFormTenant(A, (tx) => openDraft(tx, f, { ref }))).toMatchObject({ created: true });
    const rows = await q<{ id: string; status: string; reminder_status: string | null }>(
      'SELECT id::text AS id, status, reminder_status FROM web_form_drafts WHERE form_id=$1 ORDER BY created_at', [f.formId]);
    expect(rows.map((r) => [r.status, r.reminder_status])).toEqual([['finished', 'queued'], ['open', null]]);
    expect(await q("SELECT count(*)::int AS n FROM jobs WHERE type='web_forms.reminder' AND payload->>'draftId'=$1", [rows[1].id]))
      .toEqual([{ n: 0 }]);
    expect(await run(rows[1].id)).toBeNull();
    expect(sends.text).not.toHaveBeenCalled();
  });

  it('skips a closed window with no intent row, and settles switch_off without sending', async () => {
    const f = await liveForm();
    const closed = await linkedDraft(f, await person({ ago: '2 days' }));
    expect(await run(closed)).toBe('window_closed');
    expect(await intents(closed)).toEqual([]);
    const off = await linkedDraft(f, await person());
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    expect(await run(off)).toBe('switch_off');
    expect(await draft(off)).toEqual({ reminder_status: 'skipped', reminder_reason: 'switch_off' });
    expect(sends.text).not.toHaveBeenCalled();
  });

  it('marks an unclear provider outcome outcome_unknown and never sends it again', async () => {
    const f = await liveForm();
    const id = await linkedDraft(f, await person());
    sends.text.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await run(id)).toBe('uncertain');
    expect(await draft(id)).toEqual({ reminder_status: 'outcome_unknown', reminder_reason: 'uncertain' });
    expect(await intents(id)).toEqual([{ status: 'unknown' }]);
    expect(await run(id)).toBeNull();
    expect(sends.text).toHaveBeenCalledTimes(1);
  });

  it('moves the job while the draft was saved recently, instead of sending', async () => {
    const f = await liveForm();
    const id = await linkedDraft(f, await person());
    expect(await run(id, new Date(Date.now() + 5 * 60_000))).toBe('moved');
    const moved = await q<{ dedupe_key: string }>("SELECT dedupe_key FROM jobs WHERE type='web_forms.reminder' AND payload->>'draftId'=$1 ORDER BY created_at", [id]);
    expect(moved).toHaveLength(2);
    expect(moved[1].dedupe_key).toMatch(new RegExp(`^web_form_reminder:${id}:\\d+$`));
    expect(await draft(id)).toEqual({ reminder_status: 'queued', reminder_reason: null });
    expect(sends.text).not.toHaveBeenCalled();
  });

  it('skips an Instagram chat refused before any intent, and an opted-out contact', async () => {
    const f = await liveForm();
    // The customer wrote two days ago: outside Instagram's automated-message window.
    const ig = await linkedDraft(f, await person({ channel: 'instagram', ago: '2 days' }));
    const reason = await run(ig);
    expect(reason).not.toBe('sent');
    expect((await draft(ig)).reminder_status).toBe('skipped');
    expect(await intents(ig)).toEqual([]);
    expect(sends.ig).not.toHaveBeenCalled();

    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    await q("INSERT INTO consent_settings(account_id,opt_out_blocks) VALUES($1,'all_automated') ON CONFLICT (account_id) DO UPDATE SET opt_out_blocks='all_automated'", [A]);
    const who = await person();
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [who.contactId]);
    const out = await linkedDraft(f, who);
    expect(await run(out)).toBe('opted_out');
    expect(await intents(out)).toEqual([]);
    expect(sends.text).not.toHaveBeenCalled();
  });
});

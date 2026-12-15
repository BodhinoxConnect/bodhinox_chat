// v1.2-w5 on PostgreSQL: the pre-chat form end to end on the worker and app roles: details fill only
// empty fields of the visitor's own contact, a typed phone number is only a hint for staff (never on
// the contact, so in no WhatsApp campaign), linking is for admins,
// consent and the offers box are recorded on the visit, the form gates a new visitor's first write,
// and nothing crosses a workspace.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The session is whoever `as` says; the role checks, the tenant transaction and the merge are real.
const h = vi.hoisted(() => ({ session: { accountId: '', userId: '', role: 'viewer' } }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ ...h.session, sessionId: 's', user: { id: h.session.userId } }),
  assertMutation: async () => undefined,
}));
vi.mock('@/lib/auth/account', async (original) => {
  const real = await original<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  return { ...real, requireRole: async (minimum: Parameters<typeof hasMinRole>[1]) => {
    if (!hasMinRole(h.session.role as Parameters<typeof hasMinRole>[0], minimum)) throw new real.ForbiddenError('Insufficient workspace role');
    return { ...h.session };
  } };
});

import { POST as mergeRoute } from '@/app/api/contacts/merge/route';
import { GET as visitRoute } from '@/app/api/webchat/conversations/[id]/visit/route';
import { campaignReach } from '@/lib/broadcasts/create-campaign';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { ingestWebchatMessage, openSession, WebchatPublicError } from './ingest';
import { parsePageUrl } from './page-url';
import type { PrechatForm } from './prechat';
import { submitDetails } from './prechat-submit';
import { checkUploadVisitor } from './uploads';
import { getConversationVisit } from './visit';
import { visitorTokenHash } from './visitor-token';
import { parseWidgetPatch, updateWidget } from './widgets';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const page = parsePageUrl('https://shop.example.com/pricing')!;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e as { code?: string })?.code ?? `error:${String(e)}`);

let a: TenantFixture, b: TenantFixture;
interface Widget { accountId: string; widgetId: string }
let wA: Widget, wA2: Widget;
let fieldA: string, otherFieldA: string, numberFieldA: string, fieldB: string;
let version = '';
let digits = 0;
const phone = () => { digits += 1; return `9190${String(Date.now()).slice(-5)}${String(digits).padStart(3, '0')}`; };

async function widget(t: TenantFixture): Promise<Widget> {
  const [row] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [t.accountId, `P ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com'], { visitor_uploads: true }]);
  return { accountId: t.accountId, widgetId: row.id };
}
const field = async (t: TenantFixture, type = 'text') => (await q<{ id: string }>(
  'INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,$4) RETURNING id',
  [t.accountId, t.users.owner.userId, `f${randomUUID().slice(0, 8)}`, type]))[0].id;
const visitor = async (w: Widget) => visitorTokenHash((await openSession({ ...w, tokenHash: null, page, referrerHost: null })).visitorToken!);
const send = (w: Widget, tokenHash: string, text = 'Hello') => ingestWebchatMessage({ ...w, tokenHash, clientMessageId: randomUUID(), text });
const details = (w: Widget, tokenHash: string, body: Record<string, unknown>) =>
  submitDetails({ ...w, tokenHash, body: { consent: true, consent_version: version, ...body } });
const contactOf = async (tokenHash: string) => (await q<{ id: string; name: string | null; email: string | null; phone: string; opted_in_at: Date | null }>(
  'SELECT c.id,c.name,c.email,c.phone,c.opted_in_at FROM web_visitors v JOIN contacts c ON c.id=v.contact_id WHERE v.token_hash=$1', [tokenHash]))[0];
const sessionOf = async (tokenHash: string) => (await q<Record<string, unknown>>(
  `SELECT s.id, s.contact_id, s.became_lead, s.lead_at, s.consent_at, s.consent_version, s.whatsapp_opt_in_at, s.typed_phone
    FROM web_chat_sessions s JOIN web_visitors v ON v.id=s.web_visitor_id WHERE v.token_hash=$1 ORDER BY s.started_at DESC LIMIT 1`, [tokenHash]))[0];
const valuesOf = async (contactId: string) => q<{ custom_field_id: string; value: string }>(
  'SELECT custom_field_id, value FROM contact_custom_values WHERE contact_id=$1', [contactId]);
const form = (over: Record<string, unknown> = {}) => ({
  mode: 'before', fields: { name: 'required', email: 'optional', phone: 'optional' },
  questions: [{ id: 'q1', label: 'Which product?', field_id: fieldA, required: false }],
  consent: { enabled: true, text: 'I agree', policy_url: null }, whatsapp_opt_in: { enabled: true, text: 'Offers' }, starters: [], ...over,
});
const save = (w: Widget, prechat_form: unknown, t = a) => withTenant(t.context, (tx) =>
  updateWidget(tx, { accountId: t.accountId, userId: t.users.owner.userId }, w.widgetId, parseWidgetPatch({ prechat_form })));

describe.skipIf(!databases)('website chat pre-chat form on PostgreSQL (v1.2-w5)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    process.env.WEBCHAT_ENABLED = 'true';
    ({ a, b } = await createTenantPair({ label: 'webchat-w5' }));
    for (const t of [a, b])
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat w5 test', 'ops@bodhinox.test')
        ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
    wA = await widget(a);
    wA2 = await widget(a);
    [fieldA, otherFieldA, numberFieldA, fieldB] = [await field(a), await field(a), await field(a, 'number'), await field(b)];
  });
  beforeEach(async () => { version = ((await save(wA, form())).prechat_form as unknown as PrechatForm).consent.version; });

  afterAll(async () => {
    delete process.env.WEBCHAT_ENABLED;
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a?.accountId, b?.accountId].filter(Boolean)]).catch(() => undefined);
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('(1) details before any message create the contact, and the first message reuses it', async () => {
    const token = await visitor(wA);
    const number = phone();
    await details(wA, token, { name: 'Asha', email: 'asha@example.com', phone: `+${number}`, whatsapp_opt_in: true, answers: { q1: 'Shoes', q2: 'ignored' } });
    const contact = await contactOf(token);
    expect(contact).toMatchObject({ name: 'Asha', email: 'asha@example.com', opted_in_at: null });
    expect(contact.phone).toBe('');
    expect(await sessionOf(token)).toMatchObject({ contact_id: contact.id, became_lead: true, lead_at: expect.any(Date), consent_at: expect.any(Date),
      consent_version: version, whatsapp_opt_in_at: expect.any(Date), typed_phone: number });
    expect(await valuesOf(contact.id)).toEqual([{ custom_field_id: fieldA, value: 'Shoes' }]);
    expect(await q("SELECT 1 FROM conversations WHERE contact_id=$1", [contact.id])).toHaveLength(0);

    const stored = await send(wA, token);
    expect((await contactOf(token)).id).toBe(contact.id);
    const [job] = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE type='inbound.actions' AND dedupe_key=$1", [`inbound:${stored.messageId}`]);
    expect(job.payload).toMatchObject({ wasContactCreated: true, wasConversationCreated: true });
  });

  it('(2) a second submit fills only what is empty and never overwrites', async () => {
    const token = await visitor(wA);
    await details(wA, token, { name: 'Asha' });
    await details(wA, token, { name: 'Mallory', email: 'asha@example.com', answers: { q1: 'First' } });
    await details(wA, token, { name: 'Mallory', email: 'evil@example.com', answers: { q1: 'Second' } });
    const contact = await contactOf(token);
    expect(contact).toMatchObject({ name: 'Asha', email: 'asha@example.com' });
    expect(await valuesOf(contact.id)).toEqual([{ custom_field_id: fieldA, value: 'First' }]);
  });

  it('(3) missing or outdated consent changes nothing', async () => {
    const token = await visitor(wA);
    const before = await sessionOf(token);
    for (const body of [{ consent: false }, { consent: 'true' }, { consent_version: 'v0' }, { consent_version: undefined }])
      expect(await code(details(wA, token, { name: 'Asha', ...body }))).toBe('consent_required');
    expect(await code(details(wA, token, { name: '' }))).toBe('invalid');
    expect(await contactOf(token)).toBeUndefined();
    expect(await sessionOf(token)).toEqual(before);
    // The wording the visitor had open, changed since, is recorded as that wording.
    const seen = version;
    await save(wA, form({ consent: { enabled: true, text: 'A new wording', policy_url: null } }));
    await details(wA, token, { name: 'Asha', consent_version: seen });
    expect((await sessionOf(token)).consent_version).toBe(seen);
  });

  it('(4) a number another contact has is only a hint for staff, whom the admin merge can link', async () => {
    const number = phone();
    const [known] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Ravi') RETURNING id",
      [a.accountId, a.users.owner.userId, number]);
    // The same number in another workspace is never looked at.
    await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Other workspace')", [b.accountId, b.users.owner.userId, number]);
    const token = await visitor(wA);
    await details(wA, token, { name: 'Asha', phone: `+${number}` });
    const stored = await send(wA, token);
    const contact = await contactOf(token);
    expect(contact.phone).toBe('');
    expect(contact.id).not.toBe(known.id);
    expect((await sessionOf(token)).typed_phone).toBe(number);
    expect(await q('SELECT name, email, phone FROM contacts WHERE id=$1', [known.id])).toEqual([{ name: 'Ravi', email: null, phone: number }]);

    const [{ conversation_id }] = await q<{ conversation_id: string }>('SELECT conversation_id FROM messages WHERE id=$1', [stored.messageId]);
    const visit = (t: TenantFixture, mask = false) => withTenant(t.context, (tx) => getConversationVisit(tx, t.accountId, conversation_id, mask));
    expect(await visit(a)).toMatchObject({ contact_id: contact.id, details: { typed_phone: `+${number}`, consent_version: version,
      phone_match: { contact_id: known.id, name: 'Ravi' } } });
    expect((await visit(a, true))!.details.typed_phone).not.toContain(number);
    expect(await visit(b)).toBeNull();

    // The trunk-zero spelling of the number is the same person.
    await details(wA, token, { phone: `+${number.slice(0, 2)}0${number.slice(2)}`, name: 'Asha' });
    expect((await visit(a))!.details.phone_match).toEqual({ contact_id: known.id, name: 'Ravi' });

    // Only an admin or owner is offered the link, and only they can merge.
    const as = (role: 'owner' | 'admin' | 'agent' | 'viewer') => { h.session = { accountId: a.accountId, userId: a.users[role].userId, role }; };
    const read = async () => (await visitRoute(new Request('http://localhost/'), { params: Promise.resolve({ id: conversation_id }) })).json();
    const merge = async () => (await mergeRoute(new Request('http://localhost/api/contacts/merge', { method: 'POST',
      body: JSON.stringify({ keep_id: known.id, merge_id: contact.id }) }))).status;
    for (const role of ['agent', 'viewer'] as const) {
      as(role);
      expect(await read()).toMatchObject({ can_link: false, visit: { contact_id: contact.id } });
      expect(await merge()).toBe(403);
    }
    expect((await contactOf(token)).id).toBe(contact.id);
    as('admin');
    expect(await read()).toMatchObject({ can_link: true, visit: { details: { phone_match: { contact_id: known.id } } } });

    await q("UPDATE jobs SET status='done' WHERE tenant_id=$1 AND type='inbound.actions' AND status='pending'", [a.accountId]);
    expect(await merge()).toBe(200);
    expect((await contactOf(token)).id).toBe(known.id);
    expect((await visit(a))!.details.phone_match).toBeNull();
  });

  it('(5) the offers box is recorded only for an exact true, with a phone, while the form has it; never as a campaign opt-in', async () => {
    const optIn = async (body: Record<string, unknown>) => {
      const token = await visitor(wA);
      await details(wA, token, { name: 'Asha', ...body });
      expect((await contactOf(token)).opted_in_at).toBeNull();
      return (await sessionOf(token)).whatsapp_opt_in_at;
    };
    expect(await optIn({ phone: `+${phone()}`, whatsapp_opt_in: true })).toBeInstanceOf(Date);
    expect(await optIn({ phone: `+${phone()}`, whatsapp_opt_in: 'true' })).toBeNull();
    expect(await optIn({ whatsapp_opt_in: true })).toBeNull();
    await save(wA, form({ whatsapp_opt_in: { enabled: false, text: '' } }));
    expect(await optIn({ phone: `+${phone()}`, whatsapp_opt_in: true })).toBeNull();
  });

  it('(5b) a typed number nobody has stays off the contact, so no WhatsApp campaign reaches it', async () => {
    const reach = async () => (await campaignReach(a.context, { audience: { type: 'all' } })).count;
    const before = await reach();
    const token = await visitor(wA);
    const number = phone();
    await details(wA, token, { name: 'Asha', phone: `+${number}`, whatsapp_opt_in: true });
    await send(wA, token);
    expect((await contactOf(token)).phone).toBe('');
    expect((await sessionOf(token)).typed_phone).toBe(number);
    expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, number])).toHaveLength(0);
    expect(await reach()).toBe(before);
    // The count does see a contact that staff gave the number to.
    await q('UPDATE contacts SET phone=$2 WHERE id=$1', [(await contactOf(token)).id, number]);
    expect(await reach()).toBe(before + 1);
  });

  it('(6) tenancy: another workspace’s field or widget is refused, even when the stored form points at it', async () => {
    const question = (field_id: string) => form({ questions: [{ id: 'q1', label: 'x', field_id, required: false }] });
    expect(await code(save(wA, question(fieldB)))).toBe('invalid_request');
    expect(await code(save(wA, question(numberFieldA)))).toBe('invalid_request');
    expect(await code(save(wA, form(), b))).toBe('not_found');
    await q("UPDATE web_widgets SET prechat_form=jsonb_set(prechat_form,'{questions,0,field_id}',to_jsonb($2::text)) WHERE id=$1", [wA.widgetId, fieldB]);
    const token = await visitor(wA);
    await details(wA, token, { name: 'Asha', answers: { q1: 'x' } });
    expect(await valuesOf((await contactOf(token)).id)).toEqual([]);
    expect(await q('SELECT 1 FROM contact_custom_values WHERE custom_field_id = ANY($1::uuid[])', [[fieldB, otherFieldA]])).toHaveLength(0);

    await save(wA2, form());
    expect(await code(details(wA2, token, { name: 'Asha' }))).toBe('unauthorized');
    // The app role never writes a visit.
    await expect(withTenant(a.context, (tx) => tx.$executeRaw`UPDATE web_chat_sessions SET typed_phone='911234567890' WHERE account_id=${a.accountId}::uuid`)).rejects.toThrow();
  });

  it('(7) typed_phone takes digits only, and its check is validated', async () => {
    const token = await visitor(wA);
    const { id } = await sessionOf(token);
    for (const bad of ['+911234567890', 'abc', '1'.repeat(40)])
      await expect(q('UPDATE web_chat_sessions SET typed_phone=$2 WHERE id=$1', [id, bad])).rejects.toThrow();
    const checks = await q<{ convalidated: boolean }>(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='web_chat_sessions'::regclass AND pg_get_constraintdef(oid) LIKE '%typed_phone%'`);
    expect(checks).toEqual([{ convalidated: true }]);
  });

  it('(8) before mode refuses a new visitor’s message and file until the form is sent, and never an existing chat', async () => {
    await save(wA, { mode: 'off' });
    const returning = await visitor(wA);
    await send(wA, returning, 'before the form existed');
    await save(wA, form());
    const token = await visitor(wA);
    expect(await code(send(wA, token))).toBe('details_required');
    expect(await code(checkUploadVisitor(wA, token))).toBe('details_required');
    expect(await contactOf(token)).toBeUndefined();
    expect(await code(send(wA, returning, 'still here'))).toBe('ok');
    expect(await code(checkUploadVisitor(wA, returning))).toBe('ok');
    await details(wA, token, { name: 'Asha' });
    expect(await code(checkUploadVisitor(wA, token))).toBe('ok');
    expect(await code(send(wA, token))).toBe('ok');
  });

  it('(8b) a changed consent wording must be agreed to again before the first message', async () => {
    const seen = version;
    const agreed = await visitor(wA), open = await visitor(wA);
    await details(wA, agreed, { name: 'Asha' });
    expect(await code(checkUploadVisitor(wA, agreed))).toBe('ok');
    const changed = form({ consent: { enabled: true, text: `Another wording ${randomUUID()}`, policy_url: null } });
    const current = ((await save(wA, changed)).prechat_form as unknown as PrechatForm).consent.version;
    expect(await code(send(wA, agreed))).toBe('details_required');
    expect(await code(checkUploadVisitor(wA, agreed))).toBe('details_required');
    await details(wA, agreed, { name: 'Asha', consent_version: current });
    expect(await code(send(wA, agreed))).toBe('ok');
    // A visitor who still has the old wording open agrees to that one, and is not asked in a loop.
    await details(wA, open, { name: 'Open', consent_version: seen });
    expect(await code(send(wA, open))).toBe('ok');
  });

  it('(9) after mode and an off form never block; details on an off form are refused', async () => {
    await save(wA, form({ mode: 'after' }));
    const token = await visitor(wA);
    expect(await code(send(wA, token))).toBe('ok');
    await details(wA, token, { name: 'Asha' });
    expect((await contactOf(token)).name).toBe('Asha');
    await save(wA, { mode: 'off' });
    const error = await submitDetails({ ...wA, tokenHash: token, body: { name: 'x' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebchatPublicError);
    expect((error as WebchatPublicError).code).toBe('invalid');
  });

  it('(10) two submits at once make one contact', async () => {
    const token = await visitor(wA);
    await Promise.all([details(wA, token, { name: 'One' }), details(wA, token, { name: 'Two' }), details(wA, token, { name: 'Three' })]);
    const contact = await contactOf(token);
    expect(['One', 'Two', 'Three']).toContain(contact.name);
    expect(await q("SELECT 1 FROM contacts WHERE account_id=$1 AND name IN ('One','Two','Three')", [a.accountId])).toHaveLength(1);
  });
});

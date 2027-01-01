// Backlog 180 on PostgreSQL, through the real roles, row-level security and worker job: a campaign to people who did not complete a
// WhatsApp form has the people of the segment, and checks each of them again right before the send.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ whatsapp: vi.fn(), instagram: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<object>()), sendTemplateMessage: sent.whatsapp }));
vi.mock('@/lib/channels/sender', async (original) => ({ ...(await original<object>()), sendInstagramText: sent.instagram, sendInstagramCards: sent.instagram }));

import { contactInSegment } from '@/lib/audience/membership';
import { createSegment, deleteSegment, previewAudience, updateSegment } from '@/lib/audience/segments';
import { mergeContacts } from '@/lib/contacts/merge';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { broadcastIntentKey, deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { encrypt } from '@/lib/whatsapp/encryption';
import { campaignReach, createCampaign } from './create-campaign';
import { deliverInstagramBroadcast } from './instagram';

const q = async <T = Record<string, string>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const seed = String(Date.now()).slice(-6);
const DONE = ['failed', 'Already completed the form', -4705], SENT = ['sent', null, null], WAITING = ['pending', null, null];
let a: TenantFixture, b: TenantFixture, n = 0;

describe.skipIf(!fixtureDatabaseUrls())('a campaign to people who did not complete a form (backlog 180)', { timeout: 180_000 }, () => {
  const owner = () => a.users.owner.context;
  const contact = async (columns = '') => (await q(`INSERT INTO contacts(account_id,user_id,name,phone${columns && `,${columns}`}) VALUES($1,$2,$3,$4${columns && ',now()'}) RETURNING id::text`,
    [a.accountId, a.users.owner.userId, `P${n}`, `+9197${seed}${String(n++).padStart(3, '0')}`]))[0].id;
  const form = async () => (await q(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status) VALUES($1,$2,$3,'OTHER','{"version":1,"screens":[]}','published') RETURNING id::text`,
    [a.accountId, a.users.owner.userId, `Form ${randomUUID()}`]))[0].id;
  const got = (formId: string, contactId: string, days = 3) => q(`INSERT INTO whatsapp_form_sessions(account_id,flow_token,form_id,contact_id,created_at,sent_at,expires_at,whatsapp_message_id)
    VALUES($1,$2,$3,$4,now()-make_interval(days=>$5),now()-make_interval(days=>$5),now()+interval '30 days',$6)`,
  [a.accountId, randomUUID().replaceAll('-', '').repeat(2), formId, contactId, days, `wamid.${randomUUID()}`]);
  const complete = (contactId: string, when = 'now()') => q(`UPDATE whatsapp_form_sessions SET completed_at=${when} WHERE contact_id=$1`, [contactId]);
  /** A form that `people` got three days ago, and the segment of those who did not complete it. */
  const asked = async (people: number) => {
    const formId = await form(), contacts: string[] = [];
    for (let i = 0; i < people; i++) { contacts.push(await contact()); await got(formId, contacts[i]); }
    const filter = { conditions: [{ field: 'form_status', formId, op: 'not_completed', waitHours: 24 }] };
    return { formId, contacts, filter, segment: (await createSegment(owner(), { name: randomUUID(), filter })).id };
  };
  const reminder = async (segmentId: string, over: Record<string, unknown> = {}) => {
    const [{ id: templateId }] = await q("SELECT id::text FROM message_templates WHERE account_id=$1 AND name='form_reminder'", [a.accountId]);
    return (await createCampaign(owner(), { name: 'Reminder', templateId, audience: { type: 'segment', segmentId }, variables: {}, ...over })).id;
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const people = async (broadcastId: string) => Object.fromEntries((await q<{ c: string; status: string; m: string | null; e: number | null }>(
    'SELECT contact_id::text AS c, status, error_message AS m, error_code AS e FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId])).map((r) => [r.c, [r.status, r.m, r.e]]));
  const audience = async (broadcastId: string) => (await q<{ f: unknown }>('SELECT audience_filter AS f FROM broadcasts WHERE id=$1', [broadcastId]))[0].f;

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'formcheck' }));
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [a.accountId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')", [a.accountId, a.users.owner.userId, `test-${a.accountId}`, encrypt('test-only-token')]);
    await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'form_reminder','en','Marketing','APPROVED','Please finish the form')", [a.accountId, a.users.owner.userId]);
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
    sent.whatsapp.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    sent.instagram.mockReset().mockImplementation(async () => ({ messageId: `mid.${randomUUID()}` }));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('has exactly the people the segment counts, also after opt-outs, blocks, a completion and a second send', async () => {
    const { formId, contacts, filter, segment } = await asked(3);
    for (const column of ['opted_out_at', 'blocked_at']) await got(formId, await contact(column));
    await got(formId, await contact(), 0);
    const [done] = contacts;
    await complete(done, "now()-interval '1 day'");
    const count = await previewAudience(owner(), { segmentId: segment });
    expect(count).toEqual({ total: 4, sendable: 2 });
    expect(await previewAudience(owner(), { filter })).toEqual(count);
    expect((await campaignReach(owner(), { audience: { type: 'segment', segmentId: segment } })).count).toBe(count.sendable);
    const id = await reminder(segment);
    expect(Object.keys(await people(id)).sort()).toEqual(contacts.slice(1).sort());
    expect((await q('SELECT total_recipients AS n FROM broadcasts WHERE id=$1', [id]))[0].n).toBe(count.sendable);
  });

  it('skips who completed it between scheduling and sending, whatever happened to the segment or the switch', async () => {
    const { formId, contacts: [done, not], segment } = await asked(2);
    const id = await reminder(segment, { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await audience(id)).toEqual({ type: 'segment', segmentId: segment, skipIfFormCompleted: { ids: [formId], ever: true } });
    await updateSegment(owner(), segment, { filter: { conditions: [{ field: 'whatsapp', op: 'has_number' }] } });
    await deleteSegment(owner(), segment);
    vi.stubEnv('FORM_REPORTS_ENABLED', '');
    await complete(done);
    await q('UPDATE broadcasts SET scheduled_at=now() WHERE id=$1', [id]);
    await pass(id);
    expect(await people(id)).toEqual({ [done]: DONE, [not]: SENT });
    expect(sent.whatsapp).toHaveBeenCalledTimes(1);
    expect((await q('SELECT status, total_recipients, sent_count, failed_count FROM broadcasts WHERE id=$1', [id]))[0]).toEqual({ status: 'sent', total_recipients: 2, sent_count: 1, failed_count: 1 });
  });

  it('checks again on Resume and on Retry failed, never tries a skipped person again, and calls them no failure', async () => {
    const { contacts: [x, y, z], segment } = await asked(3);
    const id = await reminder(segment);
    await q("UPDATE broadcasts SET status='paused', paused_at=now() WHERE id=$1", [id]);
    await complete(x);
    await q("UPDATE broadcasts SET status='sending', paused_at=NULL WHERE id=$1", [id]);
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    sent.whatsapp.mockImplementation(async () => { throw new MetaApiError('refused', { code: 131000, httpStatus: 400 }); });
    await pass(id);
    expect(await people(id)).toMatchObject({ [x]: DONE, [y]: ['failed', expect.any(String), 131000], [z]: ['failed', expect.any(String), 131000] });
    const tried = sent.whatsapp.mock.calls.length;
    await complete(y);
    sent.whatsapp.mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(await people(id)).toEqual({ [x]: DONE, [y]: DONE, [z]: SENT });
    expect(sent.whatsapp.mock.calls.length - tried).toBe(1);
    for (const op of ['failed', 'not_received']) {
      const { id: outcome } = await createSegment(owner(), { name: randomUUID(), filter: { conditions: [{ field: 'campaign', broadcastId: id, op }] } });
      expect(await withTenant(owner(), (tx) => contactInSegment(tx, a.accountId, outcome, x)), op).toBe(false);
    }
  });

  it('leaves the person pending when the campaign is paused during their check', async () => {
    const { contacts: [c], segment } = await asked(1);
    const id = await reminder(segment), db = createAdminClient({ accountId: a.accountId, role: 'owner' });
    await complete(c);
    const { plan } = await planBroadcastResume(db, a.accountId, id, 'pending');
    let checks = 0;
    const run = (shouldStop: () => Promise<boolean>) => deliverBroadcast(db, plan, { accountId: a.accountId, assertLease: () => undefined, attemptId: randomUUID(), shouldStop });
    expect(await run(async () => ++checks > 1)).toMatchObject({ sent: 0, stopped: true });
    expect(await people(id)).toEqual({ [c]: WAITING });
    await run(async () => false);
    expect(await people(id)).toEqual({ [c]: DONE });
  });

  it('keeps the result of a message that went out before the person completed the form', async () => {
    const { contacts: [c], segment } = await asked(1);
    const id = await reminder(segment);
    const [{ row, phone }] = await q('SELECT r.id::text AS row, c.phone_normalized AS phone FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1', [id]);
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1::uuid,$2,'accepted',$3)",
      [a.accountId, `${a.accountId}:${broadcastIntentKey(id, row, phone)}`, JSON.stringify({ messageId: `wamid.${row}` })]);
    await complete(c);
    await pass(id);
    expect(await people(id)).toEqual({ [c]: SENT });
    expect(sent.whatsapp).not.toHaveBeenCalled();
  });

  it('finds the completion of a person whose contacts were merged while the campaign was sending', async () => {
    const { contacts: [first, merged], segment } = await asked(2);
    const id = await reminder(segment), kept = await contact();
    await q("UPDATE broadcast_recipients SET created_at=created_at + interval '1 second' WHERE broadcast_id=$1 AND contact_id=$2", [id, merged]);
    await q("UPDATE contacts SET phone='' WHERE id=$1", [kept]);
    sent.whatsapp.mockImplementationOnce(async () => {
      await complete(merged);
      await mergeContacts({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, kept, merged);
      return { messageId: `wamid.${randomUUID()}` };
    });
    await pass(id);
    expect(await people(id)).toEqual({ [first]: SENT, [kept]: DONE });
  });

  it('leaves other campaigns alone: those who completed it, and one of several "any" reasons', async () => {
    const { formId, contacts: [c, d], filter, segment } = await asked(2);
    await complete(c, "now()-interval '1 day'");
    const completed = await createSegment(owner(), { name: randomUUID(), filter: { conditions: [{ field: 'form_status', formId, op: 'completed' }] } });
    const thanks = await reminder(completed.id);
    expect(await audience(thanks)).toEqual({ type: 'segment', segmentId: completed.id });
    await pass(thanks);
    expect(await people(thanks)).toEqual({ [c]: SENT });
    // c is in for another reason and completed it before this campaign was made; d completes it after.
    await updateSegment(owner(), segment, { filter: { match: 'any', conditions: [...filter.conditions, { field: 'form_status', formId, op: 'completed' }] } });
    const any = await reminder(segment);
    await complete(d);
    await pass(any);
    expect(await people(any)).toEqual({ [c]: SENT, [d]: DONE });
  });

  it('holds together with "Only people who opted in" and countries: counted = fixed = sent, also on Retry failed (backlog 72)', async () => {
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', 'true');
    const { formId, contacts: [finishes, leaves, stays, never], segment } = await asked(4);
    await q('UPDATE contacts SET opted_in_at=now() WHERE id=ANY($1::uuid[])', [[finishes, leaves, stays]]);
    const abroad = await contact('opted_in_at');
    await q("UPDATE contacts SET phone=$2 WHERE id=$1", [abroad, `+97150${seed}1`]);
    await got(formId, abroad);
    const limits = { type: 'segment', segmentId: segment, onlyOptedIn: true, countries: ['IN'] };
    expect((await campaignReach(owner(), { audience: limits })).count).toBe(3);
    const id = await reminder(segment, { audience: limits });
    expect(await audience(id)).toEqual({ ...limits, skipIfFormCompleted: { ids: [formId], ever: true } });
    expect(Object.keys(await people(id)).sort()).toEqual([finishes, leaves, stays].sort());
    expect(await people(id)).not.toHaveProperty(never);
    await complete(finishes);
    await q('UPDATE contacts SET opted_in_at=NULL WHERE id=$1', [leaves]);
    await pass(id);
    expect(await people(id)).toEqual({ [finishes]: DONE, [leaves]: ['failed', 'Contact is no longer opted in', null], [stays]: SENT });
    // Opted in again, but the form is done by now: the second check holds on the retry too.
    await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [leaves]);
    await complete(leaves);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(await people(id)).toEqual({ [finishes]: DONE, [leaves]: DONE, [stays]: SENT });
    expect(sent.whatsapp).toHaveBeenCalledTimes(1);
  });

  it.each([['Hi', null], [null, { $instagram: { kind: 'cards', template_id: randomUUID(), name: 'Saved', payload: { cards: [{ title: 'Red saree', subtitle: 'New' }] } } }]])('checks before each Instagram message too, and "Retry failed" leaves the person out (%s)', async (text, content) => {
    const { formId, contacts: [c] } = await asked(1);
    const [{ id }] = await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,channel,message_text,audience_filter,template_variables) VALUES($1,$2,'IG','','sending','instagram',$4,$3,$5) RETURNING id::text`,
      [a.accountId, a.users.owner.userId, JSON.stringify({ type: 'segment', skipIfFormCompleted: { ids: [formId], ever: true } }), text, content && JSON.stringify(content)]);
    await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params) VALUES($1,$2,$3,'pending','[\"P\"]')", [a.accountId, id, c]);
    await complete(c);
    await deliverInstagramBroadcast(a.accountId, id, 'pending', { assertLease: () => undefined, paceMs: 0 });
    expect(await people(id)).toEqual({ [c]: DONE });
    expect(await deliverInstagramBroadcast(a.accountId, id, 'failed', { assertLease: () => undefined, paceMs: 0 })).toMatchObject({ sent: 0, failed: 0, remaining: 0 });
    expect(sent.instagram).not.toHaveBeenCalled();
  });
});

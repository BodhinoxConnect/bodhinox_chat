// The v3.1-b retargeting conditions and their choices against real rows: who tapped which button of which campaign,
// who chose which answer of which form, and nobody from another workspace.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { assertFilterReferences, AudienceNotFoundError, compileAudienceFilter, parseAudienceFilter, type AudienceFilter } from './filter';
import { contactInSegment } from './membership';
import { campaignButtons, choiceForms } from './retarget-options';
import { createSegment, deleteSegment, previewAudience, segmentCards } from './segments';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture;
const people = Object.fromEntries(['yes', 'no', 'typed', 'other', 'loose', 'address'].map((name) => [name, randomUUID()])) as Record<string, string>;
const [campaign, otherCampaign, form, otherForm, systemForm, plainForm] = Array.from({ length: 6 }, (): string => randomUUID());
let campaignB = '', formB = '', contactB = '';

const tapped = (broadcastId = campaign, button = 'Yes') => ({ field: 'campaign_button', broadcastId, button, op: 'tapped' });
const answered = (questionId = 'colour', optionId = 'red', formId = form) => ({ field: 'form_answer', formId, questionId, optionId, op: 'answered' });
const filterOf = (...conditions: unknown[]): AudienceFilter => parseAudienceFilter({ conditions });

/** The contacts a compiled filter returns, read as the constrained app role. */
const match = (t: TenantFixture, filter: AudienceFilter) => withTenant(t.users.agent.context, async (tx) =>
  (await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text FROM contacts c WHERE ${compileAudienceFilter(t.accountId, filter)}`).map((row) => row.id).sort());
const names = async (...conditions: unknown[]) => {
  const ids = await match(a, filterOf(...conditions));
  return Object.keys(people).filter((name) => ids.includes(people[name])).concat(ids.filter((id) => !Object.values(people).includes(id)));
};
const check = (t: TenantFixture, filter: AudienceFilter) => withTenant(t.users.agent.context, (tx) => assertFilterReferences(tx, t.accountId, filter));

const definition = (fields: unknown[]) => JSON.stringify({ version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send', fields }] });
const CHOICES = [
  { id: 'colour', type: 'radio', label: 'Colour', options: [{ id: 'red', title: 'Red' }, { id: 'blue', title: 'Blue' }] },
  { id: 'extras', type: 'checkboxes', label: 'Extras', options: [{ id: 'red', title: 'Red bag' }, { id: 'gift', title: 'Gift wrap' }] },
  { id: 'notes', type: 'short_text', label: 'Notes' },
];

async function seedForm(t: TenantFixture, id: string, name: string, fields: unknown[], systemKind: string | null = null) {
  await q("INSERT INTO whatsapp_forms(id,account_id,user_id,name,category,definition,system_kind) VALUES($1,$2,$3,$4,'OTHER',$5::jsonb,$6)",
    [id, t.accountId, t.context.userId, name, definition(fields), systemKind]);
}
const respond = (t: TenantFixture, formId: string | null, contactId: string, response: unknown) =>
  q('INSERT INTO whatsapp_form_responses(account_id,form_id,contact_id,message_id,response) VALUES($1,$2,$3,$4,$5::jsonb)',
    [t.accountId, formId, contactId, `wamid.${randomUUID()}`, JSON.stringify(response)]);

/** One campaign message in the chat, as thread-message.ts stores it; returns its internal id. */
async function sendTo(t: TenantFixture, broadcastId: string, contactId: string, conversationId: string) {
  const wamid = `wamid.${randomUUID()}`;
  await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_message_id) VALUES($1,$2,$3,'read',$4)",
    [t.accountId, broadcastId, contactId, wamid]);
  return (await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'bot','template','Sale?',$3) RETURNING id`, [t.accountId, conversationId, wamid]))[0].id;
}
const reply = (t: TenantFixture, conversationId: string, text: string, to: string | null, type = 'interactive', replyId: string | null = `payload-${text}`) =>
  q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_reply_id,reply_to_message_id,message_id)
    VALUES($1,$2,'customer',$3,$4,$5,$6,$7)`, [t.accountId, conversationId, type, text, replyId, to, `wamid.${randomUUID()}`]);

describe.skipIf(!fixtureDatabaseUrls())('retargeting by button or form answer on PostgreSQL (v3.1-b)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'retarget' }));
    const user = a.context.userId;
    await q(`INSERT INTO broadcasts(id,account_id,user_id,name,template_name,status) VALUES
      ($1,$3,$4,'Sale','sale_tpl','sent'),($2,$3,$4,'Other','gone_tpl','sent')`, [campaign, otherCampaign, a.accountId, user]);
    await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name) VALUES($1,$2,1,'sale_tpl_b')`, [a.accountId, campaign]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,body_text,buttons) VALUES
      ($1,$2,'sale_tpl','en_US','Sale?','[{"type":"QUICK_REPLY","text":"Yes"},{"type":"QUICK_REPLY","text":"No"},{"type":"URL","text":"Shop","url":"https://example.com"}]'),
      ($1,$2,'sale_tpl_b','en_US','Sale?','[{"type":"QUICK_REPLY","text":"Maybe"}]'),
      ($1,$2,'unused_tpl','en_US','Hi','[{"type":"QUICK_REPLY","text":"Unused"}]')`, [a.accountId, user]);
    let n = 0;
    const chats: Record<string, string> = {};
    for (const [name, id] of Object.entries(people)) {
      await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [id, a.accountId, user, name, `1415555030${n++}`]);
      chats[name] = (await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
        [a.accountId, user, id, a.whatsappConfigId]))[0].id;
    }
    for (const name of ['yes', 'no', 'typed', 'loose', 'address']) {
      const sent = await sendTo(a, campaign, people[name], chats[name]);
      if (name === 'yes') await reply(a, chats.yes, 'Yes', sent);
      if (name === 'no') await reply(a, chats.no, 'No', sent);
      if (name === 'typed') await reply(a, chats.typed, 'Yes', sent, 'text', null);
      if (name === 'loose') await reply(a, chats.loose, 'Yes', null);
      if (name === 'address') await reply(a, chats.address, '12 Hill Road', sent, 'interactive', null);
    }
    // "other" got both campaigns and tapped Yes on the other one only.
    await sendTo(a, campaign, people.other, chats.other);
    const second = await sendTo(a, otherCampaign, people.other, chats.other);
    await reply(a, chats.other, 'Yes', second);
    await reply(a, chats.other, '4 Lake View', second, 'interactive', null);

    await seedForm(a, form, 'Survey', CHOICES);
    await seedForm(a, otherForm, 'Survey 2', CHOICES);
    await seedForm(a, plainForm, 'Only text', [CHOICES[2]]);
    await seedForm(a, systemForm, 'System', CHOICES, 'date_picker');
    await respond(a, form, people.yes, { colour: 'red', extras: ['gift'], notes: 'red' });
    await respond(a, form, people.no, { colour: 'blue', extras: ['red', 'gift'] });
    await respond(a, null, people.typed, { colour: 'red' });
    await respond(a, otherForm, people.other, { colour: 'red' });

    campaignB = b.broadcastId;
    contactB = b.contactId;
    formB = randomUUID();
    await reply(b, b.conversationId, 'Yes', await sendTo(b, campaignB, contactB, b.conversationId));
    await seedForm(b, formB, 'Survey', CHOICES);
    await respond(b, formB, contactB, { colour: 'red' });
  }, 120_000);
  afterAll(async () => {
    if (a && b) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('finds only the people who tapped that button on that campaign', async () => {
    expect(await names(tapped())).toEqual(['yes']);
    expect(await names(tapped(campaign, 'No'))).toEqual(['no']);
    expect(await names(tapped(campaign, 'yes'))).toEqual([]); // the exact label
    expect(await names(tapped(otherCampaign))).toEqual(['other']);
    expect(await names(tapped(campaign, '12 Hill Road'))).toEqual([]); // a shared address is no button
  });

  it('finds only the people who chose that answer in that form', async () => {
    expect(await names(answered())).toEqual(['yes']);
    expect(await names(answered('colour', 'blue'))).toEqual(['no']);
    expect(await names(answered('extras', 'gift'))).toEqual(['yes', 'no']);
    expect(await names(answered('extras', 'red'))).toEqual(['no']);
    expect(await names(answered('colour', 'red', otherForm))).toEqual(['other']);
    expect(await names(tapped(), answered())).toEqual(['yes']);
  });

  it('keeps workspaces apart', async () => {
    expect(await match(b, filterOf(tapped(campaignB)))).toEqual([contactB]);
    expect(await match(b, filterOf(answered('colour', 'red', formB)))).toEqual([contactB]);
    // B naming A's campaign or form is refused, and a filter compiled anyway finds nobody.
    await expect(check(b, filterOf(tapped()))).rejects.toThrow('Some campaigns in this filter are unavailable in this workspace');
    await expect(check(b, filterOf(answered()))).rejects.toThrow('Some forms in this filter are unavailable in this workspace');
    expect(await match(b, filterOf(tapped()))).toEqual([]);
    expect(await match(b, filterOf(answered()))).toEqual([]);
  });

  it('accepts only a choice question and one of its answers, in a form of the workspace, with the retargeting feature', async () => {
    await expect(check(a, filterOf(tapped(), answered(), answered('extras', 'gift')))).resolves.toBeUndefined();
    await expect(check(a, filterOf(answered('colour', 'red', form.toUpperCase())))).resolves.toBeUndefined();
    for (const bad of [answered('notes', 'red'), answered('gone', 'red'), answered('colour', 'gift')])
      await expect(check(a, filterOf(bad))).rejects.toThrow('A form question or answer in this filter is no longer available');
    await expect(check(a, filterOf(answered('colour', 'red', systemForm)))).rejects.toThrow('Some forms in this filter are unavailable');
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [a.accountId]);
    try {
      await expect(check(a, filterOf(tapped()))).rejects.toThrow(/Retargeting/);
      await expect(check(a, filterOf(answered()))).rejects.toThrow(/Retargeting/);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
    }
  });

  it('while switched off refuses them, shows a saved segment as unusable and leaves flows without an answer', async () => {
    const ctx = a.users.agent.context;
    const segment = await createSegment(ctx, { name: 'Tapped yes', filter: filterOf(tapped()) });
    const inSegment = () => withTenant(ctx, (tx) => contactInSegment(tx, a.accountId, segment.id, people.yes));
    expect(await inSegment()).toBe(true);
    expect((await segmentCards(ctx)).find((card) => card.id === segment.id)?.total).toBe(1);
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    for (const condition of [tapped(), answered()]) {
      await expect(createSegment(ctx, { name: 'New', filter: filterOf(condition) })).rejects.toThrow('Audience tools are switched off');
      await expect(previewAudience(ctx, { filter: filterOf(condition) })).rejects.toThrow('Audience tools are switched off');
      expect(await names(condition)).toEqual([]);
    }
    expect((await segmentCards(ctx)).find((card) => card.id === segment.id)?.total).toBeNull();
    // Unknown, not false: "is not in this segment" must not hold for everyone.
    expect(await inSegment()).toBeNull();
    await deleteSegment(ctx, segment.id);
  });

  it('has a valid index for the tap lookup', async () => {
    expect(await q(`SELECT i.indisvalid AS valid, pg_get_expr(i.indpred, i.indrelid) AS predicate FROM pg_index i
      WHERE i.indexrelid='messages_button_reply_idx'::regclass`)).toEqual([{ valid: true, predicate: expect.stringContaining('reply_to_message_id IS NOT NULL') }]);
    // The condition's own SQL uses it. On a tiny table any index looks as good as another, so this chat is long: 4,000 sent
    // messages of the same workspace and a tapped button on every fifth.
    const [chat] = await q<{ id: string }>('SELECT id FROM conversations WHERE account_id=$1 AND contact_id=$2', [a.accountId, people.loose]);
    await q(`WITH sent AS (INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
        SELECT $1,$2,'bot','template','Plan',$3||g FROM generate_series(1,4000) g RETURNING account_id,conversation_id,id,message_id)
      INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_reply_id,reply_to_message_id,message_id)
        SELECT account_id,conversation_id,'customer','interactive','Plan','p',id,message_id||'r' FROM sent WHERE right(message_id,1) IN ('0','5')`,
      [a.accountId, chat.id, `wamid.plan-${randomUUID()}-`]);
    await q('ANALYZE messages');
    const compiled = compileAudienceFilter(a.accountId, filterOf(tapped()));
    const plan = await withTenant(a.users.agent.context, async (tx) => {
      await tx.$executeRaw`SELECT set_config('enable_seqscan','off',true), set_config('enable_hashjoin','off',true), set_config('enable_mergejoin','off',true)`;
      return tx.$queryRawUnsafe<Record<string, string>[]>(`EXPLAIN SELECT 1 FROM contacts c WHERE c.id='${people.yes}' AND ${compiled.text}`, ...compiled.values);
    }, getPrisma());
    await q("DELETE FROM messages WHERE account_id=$1 AND content_text='Plan'", [a.accountId]);
    expect(JSON.stringify(plan)).toContain('messages_button_reply_idx');
    // And it names the index's columns and its whole predicate.
    for (const part of ['m.account_id=', 'm.reply_to_message_id=', "m.sender_type='customer'", "m.content_type='interactive'"]) expect(compiled.text).toContain(part);
  });

  it('offers the builder the choice questions and the reply buttons of this workspace only', async () => {
    const ctx = a.users.agent.context;
    const forms = await choiceForms(ctx);
    expect(forms.map((f) => f.name).sort()).toEqual(['Survey', 'Survey 2']);
    expect(forms.find((f) => f.id === form)?.questions).toEqual([
      { id: 'colour', label: 'Colour', options: [{ id: 'red', title: 'Red' }, { id: 'blue', title: 'Blue' }] },
      { id: 'extras', label: 'Extras', options: [{ id: 'red', title: 'Red bag' }, { id: 'gift', title: 'Gift wrap' }] },
    ]);
    // The template and its A/B version; without a template, the taps on record (never a shared address).
    expect(await campaignButtons(ctx, campaign)).toEqual(['Maybe', 'No', 'Yes']);
    expect(await campaignButtons(ctx, otherCampaign)).toEqual(['Yes']);
    await expect(campaignButtons(ctx, campaignB)).rejects.toBeInstanceOf(AudienceNotFoundError);
    await expect(campaignButtons(b.users.agent.context, campaign)).rejects.toBeInstanceOf(AudienceNotFoundError);
  });
});

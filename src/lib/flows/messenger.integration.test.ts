// v2.3-g, piece C, on PostgreSQL: Messenger flows answer real inbound jobs. Meta is stubbed; everything else is ours.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { mediaObjectUrl } from '@/lib/storage/client';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { customerSays, intents, liveFlow, messengerOn, newCustomer, newPage, q, runs, setPlan, stubMeta, type Customer } from '@/test/messenger-chats';
import { handleFlowContactEvent } from './contact-event-start';
import { handleFlowTimer, replayRun, startFlowById } from './engine';

const inJob = <T>(accountId: string, work: () => Promise<T>) => withJobScope({ accountId, role: 'owner' }, work);

vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'https://files.example.test/signed' }));

const hi: [string, Record<string, unknown>] = ['keyword', { keywords: ['hi'], match_type: 'exact' }];
const say = (text: string, next = ''): [string, Record<string, unknown>] => ['send_message', { text, ...(next ? { next_node_key: next } : {}) }];
const ask = (next: string, more: Record<string, unknown> = {}): [string, Record<string, unknown>] => ['collect_input', { prompt_text: 'Your name?', var_key: 'name', next_node_key: next, ...more }];
const end: [string, Record<string, unknown>] = ['end', {}];

describe.skipIf(!fixtureDatabaseUrls())('[v2.3-g] Messenger flows answer', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, page = '', c: Customer;
  let sent: ReturnType<typeof stubMeta>['sent'], meta: ReturnType<typeof stubMeta>['meta'];
  const texts = () => sent.map((m) => m.text ?? (m.attachment?.payload.text as string | undefined) ?? m.attachment?.type);
  const age = (interval: string) => q('UPDATE messages SET created_at=created_at-$2::interval WHERE conversation_id=$1', [c.chat, interval]);
  const timer = async (kind: string) => {
    const [job] = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='flow.timer' AND payload->>'kind'=$2 ORDER BY created_at DESC LIMIT 1", [a.accountId, kind]);
    return inJob(a.accountId, () => handleFlowTimer({ accountId: a.accountId, ...job.payload } as Parameters<typeof handleFlowTimer>[0]));
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'messenger-flows' }); a = pair.a; }, 120_000);
  beforeEach(async () => {
    messengerOn({ S3_BUCKET: 'b', S3_ENDPOINT: 'https://s3.example.test', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' });
    ({ sent, meta } = stubMeta());
    await setPlan(a.accountId, true);
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [a.accountId]);
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
    page = await newPage(a);
    c = await newCustomer(a, page);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await cleanupTenants([pair.a.accountId, pair.b.accountId]).catch(() => undefined); await closeFixture(); await disconnectDatabases(); });

  it('a keyword starts it; a question with Skip, a button and a list go as Messenger takes them, and their taps and answers continue it', async () => {
    await liveFlow(a, hi, {
      ask: ask('menu', { skip_label: 'Skip', skip_next: 'menu' }),
      menu: ['send_buttons', { text: 'Hello {{vars.name}}', buttons: [{ reply_id: 'yes', title: 'Yes', next_node_key: 'list' }] }],
      list: ['send_list', { text: 'Pick', button_label: 'Open', sections: [{ rows: Array.from({ length: 13 }, (_, i) => ({ reply_id: `r${i}`, title: `Row ${i}`, next_node_key: 'bye' })) }] }],
      bye: say('Bye', 'end'), end,
    });
    const first = await customerSays(a, c, 'hi');
    expect(sent).toEqual([{ text: 'Your name?', quick_replies: [expect.objectContaining({ title: 'Skip' })] }]);
    await first.again();
    expect(sent).toHaveLength(1);
    await customerSays(a, c, 'Asha');
    expect(sent[1]).toEqual({ attachment: { type: 'template', payload: { template_type: 'button', text: 'Hello Asha', buttons: [{ type: 'postback', title: 'Yes', payload: 'yes' }] } } });
    await customerSays(a, c, 'Yes', { tap: 'yes' });
    expect(sent[2]).toMatchObject({ text: 'Pick' });
    expect(sent[2].quick_replies).toHaveLength(13);
    await customerSays(a, c, 'Row 12', { tap: 'r12' });
    expect(texts()).toEqual(['Your name?', 'Hello Asha', 'Pick', 'Bye']);
    expect(await runs(c.chat)).toMatchObject([{ status: 'completed' }]);
    const rows = await q("SELECT sender_type, status, message_id FROM messages WHERE conversation_id=$1 AND sender_type<>'customer'", [c.chat]);
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.sender_type === 'bot' && row.status === 'sent' && String(row.message_id).startsWith('m_out_'))).toBe(true);
    expect((await intents(a.accountId)).map((i) => i.status)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    expect(sent.some((m) => m.tag)).toBe(false);
  });

  it('a default reply every N days answers once in that time (v3.3-b)', async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    vi.stubEnv('IG_DEFAULT_REPLY_V2_ENABLED', 'true');
    const flow = await liveFlow(a, ['default_reply', { frequency: 'once_per_24h', every_days: 3 }], { d: say('default', 'end'), end });
    const write = async (hours: number) => {
      await q("UPDATE flow_runs SET started_at=now()-make_interval(hours => $2::int) WHERE flow_id=$1", [flow, hours]);
      await customerSays(a, c, 'hi');
      return texts().length;
    };
    expect([await write(0), await write(1), await write(71), await write(73)]).toEqual([1, 1, 1, 2]);
  });

  it('starts on a first message, a new contact, a tap nobody waited for, every message, and as the default reply; an old "any" flow never', async () => {
    await liveFlow(a, hi, { any: say('ANY', 'end'), end }, 'any');
    await liveFlow(a, ['default_reply', { frequency: 'every_time' }], { d: say('default', 'end'), end });
    await customerSays(a, c, 'hi');
    expect(texts()).toEqual(['default']);
    await liveFlow(a, ['button_reply', { reply_ids: ['menu:prices'] }], { b: say('button', 'end'), end });
    await customerSays(a, c, 'Prices', { tap: 'menu:prices' });
    await liveFlow(a, ['first_inbound_message', {}], { f: say('first', 'end'), end });
    await customerSays(a, c, 'x', { first: true });
    await liveFlow(a, ['contact_created', {}], { n: say('new', 'end'), end });
    await customerSays(a, c, 'x', { first: true, created: true });
    expect(texts()).toEqual(['default', 'button', 'first', 'new']);
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [a.accountId]);
    await liveFlow(a, ['message_received', {}], { e: say('every', 'end'), end });
    await customerSays(a, c, 'x');
    const [job] = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND payload->>'kind'='message_received' ORDER BY created_at DESC LIMIT 1", [a.accountId]);
    // The contact's WhatsApp STOP is not Messenger's.
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [c.contact]);
    expect(await inJob(a.accountId, () => handleFlowContactEvent(a.accountId, job.payload))).toBe(1);
    expect(texts().at(-1)).toBe('every');
  });

  it('sends the stored file with its caption, and refuses one that is too large or of a type Messenger does not take, before an intent', async () => {
    const file = async (type: string, size: number) => {
      const key = `account-${a.accountId}/${randomUUID()}-a.png`;
      await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'flow-media',$2,$3,$4)", [a.accountId, key, type, size]);
      return mediaObjectUrl('flow-media', key);
    };
    const flow = async (url: string) => {
      await q("UPDATE flows SET status='archived' WHERE account_id=$1", [a.accountId]);
      await liveFlow(a, hi, { m: ['send_media', { media_type: 'image', media_url: url, caption: 'Look', next_node_key: 'end' }], end });
      c = await newCustomer(a, page);
      await customerSays(a, c, 'hi');
    };
    const url = await file('image/png', 1000);
    await flow(url);
    expect(sent).toEqual([{ attachment: { type: 'image', payload: { url: 'https://files.example.test/signed' } } }, { text: 'Look' }]);
    expect(await q("SELECT content_type, media_url FROM messages WHERE conversation_id=$1 AND sender_type='bot' ORDER BY arrival_sequence", [c.chat]))
      .toEqual([{ content_type: 'image', media_url: url }, { content_type: 'text', media_url: null }]);
    const before = (await intents(a.accountId)).length;
    for (const bad of [await file('image/png', 25 * 1024 * 1024 + 1), await file('image/webp', 1000)]) {
      await flow(bad);
      expect((await runs(c.chat))[0].status).toBe('failed');
    }
    await expect(flow('https://elsewhere.example.test/a.png')).rejects.toThrow();
    // Only the holding message of a failed run went out.
    expect(sent.slice(2).every((m) => typeof m.text === 'string' && m.text !== 'Look')).toBe(true);
    expect((await intents(a.accountId)).length - before).toBe(sent.length - 2);
  });

  it('a wait that ends after the 24 hours sends nothing, and never with the Human Agent tag', async () => {
    await liveFlow(a, hi, { one: say('One', 'later'), later: ['send_message', { text: 'Late', delay_seconds: 60, next_node_key: 'end' }], end });
    await customerSays(a, c, 'hi');
    await age('24 hours');
    expect(await timer('delay')).toBe('fired');
    expect(texts()).toEqual(['One']);
    expect(await runs(c.chat)).toMatchObject([{ status: 'cancelled', end_reason: 'window_closed' }]);
  });

  it('an unclear send stays unknown and is never repeated', async () => {
    await liveFlow(a, hi, { one: say('One', 'end'), end });
    meta.answer = () => { throw new TypeError('connection lost'); };
    const message = await customerSays(a, c, 'hi').catch(() => null);
    expect(sent).toHaveLength(1);
    expect((await intents(a.accountId))[0].status).toBe('unknown');
    meta.answer = () => new Response(JSON.stringify({ message_id: 'm_again' }));
    await message?.again().catch(() => undefined);
    expect(sent).toHaveLength(1);
  });

  it('a text that its variables make too long is refused before an intent', async () => {
    await liveFlow(a, hi, { ask: ask('long'), long: ['send_buttons', { text: '{{vars.name}}', buttons: [{ reply_id: 'y', title: 'Yes', next_node_key: 'end' }] }], end });
    await customerSays(a, c, 'hi');
    await customerSays(a, c, 'x'.repeat(641));
    expect(texts().slice(1)).not.toContain('x'.repeat(641));
    expect(await runs(c.chat)).toMatchObject([{ status: 'failed' }]);
  });

  it.each(['switch', 'plan'] as const)('%s off: nothing starts, and a waiting run ends without a send by a message, its timer, a replay', async (what) => {
    const flow = await liveFlow(a, hi, { ask: ask('bye', { timeout_minutes: 5, after_timeout: 'bye' }), bye: say('Bye', 'end'), end });
    const off = () => (what === 'switch' ? Promise.resolve(vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'TRUE')) : setPlan(a.accountId, false));
    const waiting = async () => { messengerOn(); await setPlan(a.accountId, true); c = await newCustomer(a, page); await customerSays(a, c, 'hi'); await off(); return (await runs(c.chat))[0].id; };
    const ended = async () => { expect(await runs(c.chat)).toMatchObject([{ status: 'cancelled', end_reason: 'channel_off' }]); };
    await waiting();
    await customerSays(a, c, 'Asha');
    await ended();
    await waiting();
    expect(await timer('timeout')).toBe('fired');
    await ended();
    const run = await waiting();
    expect(await inJob(a.accountId, () => replayRun({ accountId: a.accountId, runId: run }))).toBe('replayed');
    await ended();
    expect(sent.every((m) => m.text === 'Your name?')).toBe(true);
    const count = sent.length;
    c = await newCustomer(a, page);
    await customerSays(a, c, 'hi');
    expect(await inJob(a.accountId, () => startFlowById({ accountId: a.accountId, userId: a.users.owner.userId, contactId: c.contact, conversationId: c.chat, flowId: flow, entryLimit: false,
      message: { kind: 'text', text: '', meta_message_id: randomUUID() } }))).toEqual({ outcome: 'unavailable' });
    expect([await runs(c.chat), sent.length]).toEqual([[], count]);
  });

  it('a run that failed is not replayed after the person was linked to another contact and sent STOP there', async () => {
    await liveFlow(a, hi, { one: say('One', 'end'), end });
    meta.answer = () => new Response(JSON.stringify({ error: { code: 100 } }), { status: 400 });
    await customerSays(a, c, 'hi');
    const [run] = await runs(c.chat);
    expect(run.status).toBe('failed');
    const other = await newCustomer(a, page);
    await q('DELETE FROM conversations WHERE id=$1', [other.chat]);
    await q('UPDATE conversations SET contact_id=$2, bot_paused=false WHERE id=$1', [c.chat, other.contact]);
    await q('UPDATE contacts SET messenger_opted_out_at=now() WHERE id=$1', [other.contact]);
    await q("UPDATE flow_runs SET status='active', ended_at=NULL, end_reason=NULL, transition_seq=transition_seq+1 WHERE id=$1", [run.id]);
    const count = sent.length;
    expect(await inJob(a.accountId, () => replayRun({ accountId: a.accountId, runId: run.id, nodeKey: 'one' }))).toBe('replayed');
    expect(await runs(c.chat)).toMatchObject([{ status: 'cancelled', end_reason: 'contact_opted_out' }]);
    expect(sent).toHaveLength(count);
  });

  it('a step to a flow of another channel ends the run as failed', async () => {
    const other = await liveFlow(a, ['manual', {}], { x: say('WhatsApp', 'end'), end }, 'whatsapp');
    await liveFlow(a, hi, { go: ['connect_flow', { flow_id: other }] });
    await customerSays(a, c, 'hi');
    expect(await runs(c.chat)).toMatchObject([{ status: 'failed' }]);
    expect(texts()).not.toContain('WhatsApp');
  });

  it("never sends for another workspace: its chat is not found, and its flow never answers here", async () => {
    await setPlan(pair.b.accountId, true);
    const flow = await liveFlow(pair.b, hi, { one: say('B', 'end'), end });
    await customerSays(a, c, 'hi');
    const start = { userId: a.users.owner.userId, contactId: c.contact, conversationId: c.chat, flowId: flow, entryLimit: false as const, message: { kind: 'text' as const, text: '', meta_message_id: randomUUID() } };
    expect(await inJob(a.accountId, () => startFlowById({ accountId: a.accountId, ...start }))).toEqual({ outcome: 'unavailable' });
    expect(await inJob(pair.b.accountId, () => startFlowById({ accountId: pair.b.accountId, ...start }))).toEqual({ outcome: 'unavailable' });
    expect([sent, await runs(c.chat)]).toEqual([[], []]);
  });
});

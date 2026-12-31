// v2.3-g, piece C, on PostgreSQL: a typed STOP and START through the real inbound job, and what they do to the flows.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { customerSays, liveFlow, messengerOn, newCustomer, newPage, q, runs, setPlan, stubMeta, type Customer } from '@/test/messenger-chats';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

describe.skipIf(!fixtureDatabaseUrls())('[v2.3-g] STOP and START in a Messenger chat', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, page = '', c: Customer;
  let sent: ReturnType<typeof stubMeta>['sent'];
  const out = async () => (await q<{ m: boolean; w: boolean; i: boolean }>(`SELECT messenger_opted_out_at IS NOT NULL AS m, opted_out_at IS NOT NULL AS w,
    instagram_opted_out_at IS NOT NULL AS i FROM contacts WHERE id=$1`, [c.contact]))[0];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-stop' });
    a = pair.a;
    messengerOn();
    await liveFlow(a, ['keyword', { keywords: ['hi'], match_type: 'exact' }], { ask: ['collect_input', { prompt_text: 'Name?', var_key: 'n', next_node_key: 'end' }], end: ['end', {}] });
    await liveFlow(a, ['default_reply', { frequency: 'every_time' }], { d: ['send_message', { text: 'default', next_node_key: 'end' }], end: ['end', {}] });
  }, 120_000);
  beforeEach(async () => { messengerOn(); ({ sent } = stubMeta()); await setPlan(a.accountId, true); page = await newPage(a); c = await newCustomer(a, page); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await cleanupTenants([pair.a.accountId, pair.b.accountId]).catch(() => undefined); await closeFixture(); await disconnectDatabases(); });

  it('STOP ends the waiting flow and nothing answers until START; neither gets an answer, and only Messenger changes', async () => {
    await customerSays(a, c, 'hi');
    await customerSays(a, c, 'Stop');
    expect(await runs(c.chat)).toMatchObject([{ status: 'cancelled', end_reason: 'contact_opted_out' }]);
    expect(await out()).toEqual({ m: true, w: false, i: false });
    await customerSays(a, c, 'hi');
    await customerSays(a, c, 'anything');
    expect([sent.length, (await runs(c.chat)).length]).toEqual([1, 1]);
    await customerSays(a, c, 'START');
    expect([sent.length, await out()]).toEqual([1, { m: false, w: false, i: false }]);
    await customerSays(a, c, 'hi');
    expect(sent.map((m) => m.text)).toEqual(['Name?', 'Name?']);
  });

  it('a tap or a longer text with the word is no STOP', async () => {
    await customerSays(a, c, 'STOP', { tap: 'stop' });
    await customerSays(a, c, 'please stop');
    expect(await out()).toMatchObject({ m: false });
  });

  it.each([['the switch off', () => vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '')], ['no Messenger in the plan', () => setPlan(a.accountId, false)],
    ['a blocked contact', () => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c.contact])]] as const)('is saved with %s', async (_name, make) => {
    await make();
    await customerSays(a, c, 'STOP');
    expect([await out(), sent]).toEqual([{ m: true, w: false, i: false }, []]);
  });

  it('is saved when the chat is gone before its job runs', async () => {
    const gone = randomUUID();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const job = (contentText: string) => ({ kind: 'message', channel: 'messenger', accountId: a.accountId, userId: a.users.owner.userId, contactId: c.contact, conversationId: gone,
      messageId: randomUUID(), metaMessageId: 'm_gone', contentType: 'text', contentText, interactiveReplyId: null, isFirstInboundMessage: false }) as Parameters<typeof processInboundActions>[0];
    await processInboundActions(job('hi'));
    expect(await out()).toMatchObject({ m: false });
    await processInboundActions(job('STOP'));
    expect(await out()).toEqual({ m: true, w: false, i: false });
  });
});

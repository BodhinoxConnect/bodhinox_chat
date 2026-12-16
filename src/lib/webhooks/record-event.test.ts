// v1.2-c: the webhooks.record_event job with the database and the delivery queue mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ID = (n: number) => `${n}`.repeat(8) + '-3333-4333-8333-333333333333';
const CONTACT = ID(1), TAG = ID(2), CHAT = ID(3), AGENT = ID(4), DEAL = ID(5), OTHER = ID(6);

const h = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  failTable: '',
  reads: [] as { table: string; columns: string; filters: Record<string, unknown> }[],
  once: [] as string[],
  sent: [] as { event: string; data: unknown; options: unknown }[],
}));
vi.mock('@/lib/data/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const read = { table, columns: '', filters: {} as Record<string, unknown> };
      h.reads.push(read);
      const b: Record<string, unknown> = {};
      Object.assign(b, {
        select: (columns: string) => { read.columns = columns; return b; },
        eq: (column: string, value: unknown) => { read.filters[column] = value; return b; },
        maybeSingle: async () => h.failTable === table ? { data: null, error: { code: '57014' } } : { data: h.rows[table] ?? null, error: null },
      });
      return b;
    },
  }),
}));
vi.mock('@/lib/jobs/dispatch', () => ({
  dispatchOnce: async (_account: string, key: string, send: () => Promise<unknown>) => { h.once.push(key); return send(); },
}));
vi.mock('./deliver', () => ({
  dispatchWebhookEvent: async (_db: unknown, _account: string, event: string, data: unknown, options: unknown) => { h.sent.push({ event, data, options }); },
}));

import { handleWebhookRecordEventJob } from './record-event';

const apiContact = {
  id: CONTACT, phone: '919800000001', name: 'Asha', email: 'a@example.com', company: null, avatar_url: null,
  tags: [{ id: TAG, name: 'VIP', color: '#fff' }], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z',
};
const run = (event: string, ids: Record<string, unknown>) =>
  handleWebhookRecordEventJob(ACCOUNT, { ...ids, event, key: `${event}:k` });

beforeEach(() => {
  vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
  Object.assign(h, { failTable: '', reads: [], once: [], sent: [] });
  h.rows = {
    contacts: { ...apiContact, tags: undefined, notes: 'private', contact_tags: [{ tags: apiContact.tags[0] }] },
    tags: { name: 'VIP' },
    conversations: {
      id: CHAT, contact_id: CONTACT, status: 'open', channel: 'instagram', assigned_agent_id: OTHER,
      resolved_at: '2026-12-03T00:00:00Z', last_message_text: 'secret words', ai_handoff_summary: 'secret summary',
    },
    deals: {
      id: DEAL, pipeline_id: ID(7), stage_id: ID(8), contact_id: CONTACT, conversation_id: null, title: 'Order', value: '1200.50',
      currency: 'INR', status: 'open', assigned_to: AGENT, created_at: '2026-12-04T00:00:00Z', notes: 'private',
    },
    pipeline_stages: { name: 'N'.repeat(100) },
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('webhooks.record_event', () => {
  it.each(['contact.created', 'contact.updated'])('%s carries the public contact', async (event) => {
    await run(event, { contactId: CONTACT });
    expect(h.sent).toEqual([{ event, data: { contact_id: CONTACT, contact: apiContact }, options: {} }]);
    expect(h.once).toEqual([`webhook-event:${event}:k`]);
  });

  it.each(['contact.tag_added', 'contact.tag_removed'])('%s names the tag, or null once it is gone', async (event) => {
    await run(event, { contactId: CONTACT, tagId: TAG });
    h.rows.tags = null;
    await run(event, { contactId: CONTACT, tagId: TAG });
    expect(h.sent.map((sent) => sent.data)).toEqual([
      { contact_id: CONTACT, tag: { id: TAG, name: 'VIP' }, contact: apiContact },
      { contact_id: CONTACT, tag: { id: TAG, name: null }, contact: apiContact },
    ]);
  });

  it("chat events carry ids and status on the chat's channel, never message text or the AI summary", async () => {
    await run('conversation.assigned', { conversationId: CHAT, contactId: CONTACT, agentId: AGENT });
    await run('conversation.closed', { conversationId: CHAT, contactId: CONTACT });
    expect(h.sent).toEqual([
      { event: 'conversation.assigned', options: { channel: 'instagram' },
        data: { conversation_id: CHAT, contact_id: CONTACT, assigned_to_user_id: AGENT, status: 'open' } },
      { event: 'conversation.closed', options: { channel: 'instagram' },
        data: { conversation_id: CHAT, contact_id: CONTACT, assigned_to_user_id: OTHER, closed_at: '2026-12-03T00:00:00Z' } },
    ]);
    expect(JSON.stringify(h.sent)).not.toContain('secret');
    for (const read of h.reads) expect(read.columns).not.toMatch(/\*|last_message|summary/);
  });

  it('deal.created carries the deal without its notes', async () => {
    await run('deal.created', { dealId: DEAL, contactId: null });
    expect(h.sent[0].data).toEqual({
      deal_id: DEAL, pipeline_id: ID(7), stage_id: ID(8), stage_name: 'N'.repeat(80), contact_id: CONTACT, conversation_id: null,
      title: 'Order', value: 1200.5, currency: 'INR', status: 'open', assigned_to_user_id: AGENT, created_at: '2026-12-04T00:00:00Z',
    });
  });

  it('reads only its own workspace', async () => {
    await run('contact.tag_added', { contactId: CONTACT, tagId: TAG });
    await run('conversation.closed', { conversationId: CHAT });
    await run('deal.created', { dealId: DEAL });
    expect(h.reads.map((read) => read.table)).toEqual(['contacts', 'tags', 'conversations', 'deals', 'pipeline_stages']);
    for (const read of h.reads) expect(read.filters.account_id).toBe(ACCOUNT);
  });

  it('does nothing while the switch is off', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    await run('contact.created', { contactId: CONTACT });
    expect([h.reads, h.once, h.sent]).toEqual([[], [], []]);
  });

  it('refuses a malformed payload without repeating it', async () => {
    for (const payload of [
      { event: 'message.received', key: 'k', contactId: CONTACT },
      { event: 'contact.created', key: 'k', contactId: 'bad' },
      { event: 'contact.created', key: 'k' },
      { event: 'contact.created', contactId: CONTACT },
      { event: 'contact.created', contactId: CONTACT, key: '' },
      { event: 'contact.created', contactId: CONTACT, key: 'k'.repeat(201) },
      { event: 'contact.tag_added', key: 'k', contactId: CONTACT },
      { event: 'conversation.assigned', key: 'k', conversationId: CHAT },
    ]) await expect(handleWebhookRecordEventJob(ACCOUNT, payload)).rejects.toThrow(/^Invalid webhook event payload$/);
    expect(h.sent).toEqual([]);
  });

  it('sends nothing for a deleted subject, and retries (throws) when the read fails', async () => {
    h.rows = {};
    await run('contact.updated', { contactId: CONTACT });
    await run('conversation.closed', { conversationId: CHAT });
    await run('deal.created', { dealId: DEAL });
    h.failTable = 'contacts';
    await expect(run('contact.created', { contactId: CONTACT })).rejects.toThrow('Webhook event lookup failed');
    expect([h.once, h.sent]).toEqual([[], []]);
  });
});

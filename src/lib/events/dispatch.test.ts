// The events.dispatch job with its targets mocked: a WhatsApp call event (v2.0-g) only queues a webhook, and only while
// calling is on; any other event still reaches rules, flows and webhooks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: null as unknown, order: null as unknown, link: null as unknown, webhook: vi.fn(), rules: vi.fn(async () => 1), flows: vi.fn(async () => 0), exit: vi.fn(), once: [] as string[],
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({
    $queryRaw: async (sql: TemplateStringsArray) => {
      const text = sql.join('');
      if (text.includes('domain_events')) return h.row ? [h.row] : [];
      if (text.includes('FROM payment_links')) return h.link ? [h.link] : [];
      return /FROM orders\b/.test(text) && h.order ? [h.order] : [];
    },
  }),
}));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/jobs/dispatch', () => ({ dispatchOnce: async (_account: string, key: string, send: () => unknown) => { h.once.push(key); return send(); } }));
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: h.rules }));
vi.mock('@/lib/flows/event-start', () => ({ startFlowsForEvent: h.flows }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/sequences/subscriptions', () => ({ exitSequencesFor: h.exit }));

import { handleEventDispatchJob } from './dispatch';

const A = '11111111-1111-4111-8111-111111111111', E = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333';
const row = (type: string, data: Record<string, unknown>) =>
  ({ id: E, account_id: A, type, subject_kind: 'call', subject_id: C, contact_id: C, data, occurred_at: new Date('2026-12-16T10:00:00Z') });

beforeEach(() => {
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  h.once = [];
  for (const fn of [h.webhook, h.rules, h.flows, h.exit]) fn.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('handleEventDispatchJob', () => {
  it('queues one webhook for a call event and starts no rule, flow or sequence exit', async () => {
    h.row = row('call.ended', { call_id: C, status: 'completed', direction: 'inbound', phone: '919000000001' });
    await handleEventDispatchJob(A, { eventId: E });
    expect(h.webhook).toHaveBeenCalledExactlyOnceWith({}, A, 'call.ended', expect.objectContaining({ call_id: C, status: 'completed' }));
    expect(JSON.stringify(h.webhook.mock.calls)).not.toContain('919000000001');
    expect(h.once).toEqual([`domain-event:${E}:webhook`]);
    for (const fn of [h.rules, h.flows, h.exit]) expect(fn).not.toHaveBeenCalled();
  });

  it('sends nothing while calling is off, nor a recording event while recording is off', async () => {
    for (const type of ['call.recording_ready', 'call.transcript_ready'] as const) {
      h.row = row(type, { call_id: C, recording_id: E });
      await handleEventDispatchJob(A, { eventId: E });
    }
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    h.row = row('call.ended', { call_id: C });
    await handleEventDispatchJob(A, { eventId: E });
    expect([h.once, h.webhook.mock.calls, h.rules.mock.calls]).toEqual([[], [], []]);
  });

  it('runs no rule and no flow for a connected store\'s order, but still sends its webhook and ends sequences', async () => {
    const order = { id: C, external_id: '1001', status: 'paid', total_minor: BigInt(5000), currency: 'INR', contact_id: C, conversation_id: null,
      item_count: 1, customer_name: null, customer_phone: null, external_number: null, external_status: null, external_store_id: null };
    for (const [source, keys] of [['shopify', []], ['woocommerce', []], ['storefront', ['rules', 'flows']]] as const) {
      h.row = { ...row('order.paid', { order_id: C, source, status: 'paid' }), subject_kind: 'order' };
      h.order = { ...order, source };
      h.once = [];
      h.exit.mockClear();
      await handleEventDispatchJob(A, { eventId: E });
      expect(h.once, source).toEqual([...keys, 'webhook'].map((k) => `domain-event:${E}:${k}`));
      expect(h.exit).toHaveBeenCalledTimes(1);
    }
    h.order = null;
  });

  it('with store orders on, sends them to rules and flows too, with the number the store shows', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    h.order = { id: C, source: 'shopify', external_id: '450789469', external_number: '#1001', status: 'paid', total_minor: BigInt(5000), currency: 'INR',
      contact_id: C, conversation_id: null, item_count: 1, customer_name: null, customer_phone: null, external_status: null, external_store_id: null };
    h.row = { ...row('order.paid', { order_id: C, source: 'shopify', status: 'paid' }), subject_kind: 'order' };
    await handleEventDispatchJob(A, { eventId: E });
    expect(h.once).toEqual(['rules', 'flows', 'webhook'].map((k) => `domain-event:${E}:${k}`));
    expect(h.flows).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: expect.objectContaining({ data: expect.objectContaining({ order_number: '#1001' }) }) }));
    expect(JSON.stringify(h.rules.mock.calls)).toContain('#1001');

    // 36 characters that are not a UUID never reach the ::uuid cast, which would fail the job on every retry.
    h.flows.mockClear();
    h.row = { ...row('order.paid', { order_id: '-'.repeat(36), source: 'shopify', status: 'paid' }), subject_kind: 'order' };
    await handleEventDispatchJob(A, { eventId: E });
    expect(h.flows).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.flows.mock.calls)).not.toContain('#1001');
    h.order = null;
  });

  it('payment.failed and refund.completed do nothing while their switch is off, and reach every target while it is on (backlog 348)', async () => {
    h.link = { status: 'created', short_url: 'https://rzp.io/i/x', expires_at: null, subject_closed: false };
    for (const [type, subject_kind] of [['payment.failed', 'payment_link'], ['refund.completed', 'refund']]) {
      h.row = { ...row(type, { amount_minor: 500 }), subject_kind };
      for (const flag of ['', 'false', 'true']) {
        vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', flag);
        h.once = [];
        await handleEventDispatchJob(A, { eventId: E });
        expect(h.once, `${type} ${flag}`).toEqual(flag === 'true' ? ['rules', 'flows', 'webhook'].map((to) => `domain-event:${E}:${to}`) : []);
      }
    }
  });

  it('payment.failed starts nothing once its link is closed or its order paid, also between the rules and the flows', async () => {
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    h.row = { ...row('payment.failed', { amount_minor: 500 }), subject_kind: 'payment_link' };
    const open = { status: 'created', short_url: 'https://rzp.io/i/x', expires_at: null, subject_closed: false };
    for (const link of [{ ...open, status: 'paid' }, { ...open, subject_closed: true }, null]) {
      h.link = link;
      h.once = [];
      await handleEventDispatchJob(A, { eventId: E });
      expect(h.once).toEqual([`domain-event:${E}:webhook`]);
    }
    h.link = open;
    h.once = [];
    h.rules.mockImplementationOnce(async () => { h.link = { ...open, status: 'paid' }; return 1; });
    await handleEventDispatchJob(A, { eventId: E });
    expect(h.once).toEqual(['rules', 'webhook'].map((to) => `domain-event:${E}:${to}`));
  });

  it('still sends any other event to rules, flows and webhooks, with calling on or off', async () => {
    h.row = { ...row('deal.stage_changed', { deal_id: C }), subject_kind: 'deal' };
    for (const flag of ['true', '']) {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', flag);
      h.once = [];
      await handleEventDispatchJob(A, { eventId: E });
      expect(h.once).toEqual([`domain-event:${E}:rules`, `domain-event:${E}:flows`, `domain-event:${E}:webhook`]);
    }
    h.row = row('something.new', {});
    h.once = [];
    await handleEventDispatchJob(A, { eventId: E });
    expect(h.once).toEqual([]);
  });
});

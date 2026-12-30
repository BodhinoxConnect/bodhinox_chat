// Stage 2: an endpoint's channel opt-in through the shared management module
// (dashboard and public API). Omitting `channels` keeps the WhatsApp-only
// default; a bad value is a 400, never stored.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (value: string) => `enc:${value}` }));

import { createWebhook, updateWebhook, WebhookInputError } from './manage';

const writes: { op: string; values: Record<string, unknown> }[] = [];
let storedChannels: string[] | undefined;
let storedEvents: string[] | undefined;
const db = {
  from: () => {
    let values: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    Object.assign(b, {
      insert: (row: Record<string, unknown>) => { values = row; writes.push({ op: 'insert', values: row }); return b; },
      update: (row: Record<string, unknown>) => { values = row; writes.push({ op: 'update', values: row }); return b; },
      eq: () => b,
      select: () => b,
      single: async () => ({ data: { id: 'w1', created_at: 'now', ...values }, error: null }),
      maybeSingle: async () => ({ data: { id: 'w1', created_at: 'now', channels: storedChannels, events: storedEvents, ...values }, error: null }),
    });
    return b;
  },
} as unknown as DataClient;

beforeEach(() => { writes.length = 0; storedChannels = undefined; storedEvents = undefined; });

describe('webhook channels', () => {
  const body = { url: 'https://example.com/hook', events: ['message.received'] };

  it('creates a WhatsApp-only endpoint when channels are omitted, as before Instagram', async () => {
    const created = await createWebhook(db, 'acct', 'user', body);
    expect(writes[0].values.channels).toEqual(['whatsapp']);
    expect(created.channels).toEqual(['whatsapp']);
    expect(created).toHaveProperty('secret');
  });

  it('stores an opt-in into Instagram in canonical order', async () => {
    const created = await createWebhook(db, 'acct', 'user', { ...body, channels: ['instagram', 'whatsapp'] });
    expect(writes[0].values.channels).toEqual(['whatsapp', 'instagram']);
    expect(created.channels).toEqual(['whatsapp', 'instagram']);
  });

  it.each([[[]], [['sms']], ['instagram'], [null]])('refuses channels %j without writing', async (channels) => {
    await expect(createWebhook(db, 'acct', 'user', { ...body, channels })).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { channels })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });

  it('updates only the channels when that is all the body sends', async () => {
    const updated = await updateWebhook(db, 'acct', 'w1', { channels: ['instagram'] });
    expect(writes).toEqual([{ op: 'update', values: { channels: ['instagram'] } }]);
    expect(updated?.channels).toEqual(['instagram']);
  });
});

describe('website chat webhook channel (v1.2-w2)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['message.received'] };
  afterEach(() => vi.unstubAllEnvs());
  it('refuses webchat while WEBCHAT_ENABLED is off, without writing', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    await expect(createWebhook(db, 'acct', 'user', { ...body, channels: ['webchat'] })).rejects.toThrow(/whatsapp' and\/or 'instagram/);
    await expect(updateWebhook(db, 'acct', 'w1', { channels: ['whatsapp', 'webchat'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('switch off: an endpoint that already opted into webchat keeps it on edit; adding it stays refused', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    storedChannels = ['whatsapp', 'webchat'];
    const kept = await updateWebhook(db, 'acct', 'w1', { channels: ['webchat', 'instagram'] });
    expect(kept?.channels).toEqual(['instagram', 'webchat']);
    storedChannels = ['whatsapp'];
    writes.length = 0;
    await expect(updateWebhook(db, 'acct', 'w1', { channels: ['whatsapp', 'webchat'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('accepts webchat while the switch is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    const created = await createWebhook(db, 'acct', 'user', { ...body, channels: ['webchat', 'whatsapp'] });
    expect(created.channels).toEqual(['whatsapp', 'webchat']);
    const updated = await updateWebhook(db, 'acct', 'w1', { channels: ['webchat'] });
    expect(updated?.channels).toEqual(['webchat']);
  });
});

describe('Messenger webhook channel (v2.3-f)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['message.received'] };
  afterEach(() => vi.unstubAllEnvs());
  it('can be chosen only while the switch is on; a rollback keeps a stored choice and lets nobody add one', async () => {
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    expect((await createWebhook(db, 'acct', 'user', { ...body, channels: ['messenger', 'whatsapp'] })).channels).toEqual(['whatsapp', 'messenger']);
    expect((await updateWebhook(db, 'acct', 'w1', { channels: ['messenger'] }))?.channels).toEqual(['messenger']);
    await expect(createWebhook(db, 'acct', 'user', { ...body, channels: ['sms'] })).rejects.toThrow(/'instagram' and\/or 'messenger'/);
    vi.stubEnv('MESSENGER_ENABLED', '');
    writes.length = 0;
    storedChannels = ['messenger'];
    await expect(createWebhook(db, 'acct', 'user', { ...body, channels: ['messenger'] })).rejects.toThrow(/whatsapp' and\/or 'instagram/);
    expect((await updateWebhook(db, 'acct', 'w1', { channels: ['messenger', 'instagram'] }))?.channels).toEqual(['instagram', 'messenger']);
    // One stored choice does not carry the other channel in.
    await expect(updateWebhook(db, 'acct', 'w1', { channels: ['webchat', 'messenger'] })).rejects.toBeInstanceOf(WebhookInputError);
    storedChannels = ['whatsapp'];
    await expect(updateWebhook(db, 'acct', 'w1', { channels: ['whatsapp', 'messenger'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toHaveLength(1);
  });
});

describe('call events (fix-j)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['message.received', 'call.ringing'] };
  afterEach(() => vi.unstubAllEnvs());
  it('calling off: cannot be subscribed to, without writing', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    storedEvents = ['message.received'];
    await expect(createWebhook(db, 'acct', 'user', body)).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: body.events })).rejects.toBeInstanceOf(WebhookInputError);
    storedEvents = undefined;
    await expect(updateWebhook(db, 'acct', 'w1', { events: body.events })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('calling off: an endpoint keeps the ones it has on any edit, but gains none', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    storedEvents = ['message.received', 'call.ringing'];
    await updateWebhook(db, 'acct', 'w1', { events: ['call.ringing', 'order.paid'], url: 'https://hooks.example.com/y' });
    await updateWebhook(db, 'acct', 'w1', { events: ['message.received'] });
    expect(writes.map((write) => write.values.events)).toEqual([expect.arrayContaining(['call.ringing', 'order.paid']), ['message.received']]);
    writes.length = 0;
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['call.ringing', 'call.missed'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('calling on: both writes pass', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    await createWebhook(db, 'acct', 'user', body);
    await updateWebhook(db, 'acct', 'w1', { events: ['call.missed'] });
    expect(writes.map((write) => write.values.events)).toEqual([expect.arrayContaining(body.events), ['call.missed']]);
  });
});

describe('CRM events (v1.2-c)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['contact.created'] };
  afterEach(() => vi.unstubAllEnvs());
  it('switch off: cannot be subscribed to, without writing', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    storedEvents = ['message.received'];
    await expect(createWebhook(db, 'acct', 'user', body)).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['message.received', 'contact.created'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('switch off: an endpoint keeps the ones it has on edit, but gains none', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    storedEvents = ['contact.created'];
    await updateWebhook(db, 'acct', 'w1', { events: ['contact.created', 'order.paid'] });
    expect(writes).toEqual([{ op: 'update', values: { events: ['contact.created', 'order.paid'] } }]);
    writes.length = 0;
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['contact.created', 'deal.created'] })).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['contact.created', 'nope'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
  });
  it('switch on: both writes pass', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    await createWebhook(db, 'acct', 'user', body);
    await updateWebhook(db, 'acct', 'w1', { events: ['deal.created'] });
    expect(writes.map((write) => write.values.events)).toEqual([['contact.created'], ['deal.created']]);
  });
});

describe('payment events (backlog 348)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['message.received', 'payment.failed'] };
  afterEach(() => vi.unstubAllEnvs());
  it('switch off: cannot be added, but an endpoint keeps the ones it has', async () => {
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', '');
    storedEvents = ['payment.failed'];
    await expect(createWebhook(db, 'acct', 'user', body)).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['payment.failed', 'refund.completed'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
    await updateWebhook(db, 'acct', 'w1', { events: body.events });
    expect(writes).toHaveLength(1);
  });
  it('switch on: both writes pass', async () => {
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    await createWebhook(db, 'acct', 'user', body);
    await updateWebhook(db, 'acct', 'w1', { events: ['refund.completed'] });
    expect(writes).toHaveLength(2);
  });
});

describe('ticket events (v2.2-e)', () => {
  const body = { url: 'https://hooks.example.com/x', events: ['message.received', 'ticket.created'] };
  afterEach(() => vi.unstubAllEnvs());
  it('switch off: cannot be added, but an endpoint keeps the ones it has', async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    storedEvents = ['ticket.created'];
    await expect(createWebhook(db, 'acct', 'user', body)).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['ticket.created', 'ticket.status_changed'] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
    await updateWebhook(db, 'acct', 'w1', { events: body.events });
    expect(writes).toHaveLength(1);
  });
  it('switch on: both writes pass', async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    await createWebhook(db, 'acct', 'user', body);
    await updateWebhook(db, 'acct', 'w1', { events: ['ticket.status_changed'] });
    expect(writes).toHaveLength(2);
  });
});

describe('the Instagram comment event (v3.2-d)', () => {
  const EVENT = 'instagram.comment_received';
  const body = { url: 'https://hooks.example.com/x', events: [EVENT], channels: ['instagram'] };
  afterEach(() => vi.unstubAllEnvs());
  it('switch off: cannot be subscribed to, but an endpoint that has it keeps it on edit', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    storedEvents = ['message.received'];
    await expect(createWebhook(db, 'acct', 'user', body)).rejects.toBeInstanceOf(WebhookInputError);
    await expect(updateWebhook(db, 'acct', 'w1', { events: ['message.received', EVENT] })).rejects.toBeInstanceOf(WebhookInputError);
    expect(writes).toEqual([]);
    storedEvents = [EVENT];
    await updateWebhook(db, 'acct', 'w1', { events: [EVENT, 'order.paid'] });
    expect(writes).toEqual([{ op: 'update', values: { events: [EVENT, 'order.paid'] } }]);
  });
  it('switch on: both writes pass', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    await createWebhook(db, 'acct', 'user', body);
    await updateWebhook(db, 'acct', 'w1', { events: ['message.received', EVENT] });
    expect(writes.map((write) => write.values.events)).toEqual([[EVENT], ['message.received', EVENT]]);
  });
});

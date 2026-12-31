import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Conversation, Message } from '@/types';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';
import { serializeConversation, serializeMessage } from './conversations';

describe('serializeConversation', () => {
  it('gives no preview when the newest message was deleted (v1.1-r)', () => {
    expect(serializeConversation({ id: 'c', last_message_text: DELETED_PREVIEW } as unknown as Conversation).last_message_text).toBeNull();
    expect(serializeConversation({ id: 'c', last_message_text: '[deleted]' } as unknown as Conversation).last_message_text).toBe('[deleted]');
  });

  it('projects public fields + nested contact/tags and drops internals', () => {
    const conv = {
      id: 'conv1',
      user_id: 'internal-user',
      account_id: 'internal-acct',
      contact_id: 'c1',
      status: 'open',
      last_message_text: 'hi',
      last_message_at: '2026-01-01T00:00:00Z',
      unread_count: 2,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      contact: {
        id: 'c1',
        phone: '+1',
        name: 'Jane',
        tags: [{ id: 't1', name: 'vip', color: '#fff' }],
      },
    } as unknown as Conversation;

    const out = serializeConversation(conv);
    expect(out).not.toHaveProperty('user_id');
    expect(out).not.toHaveProperty('account_id');
    expect(out.contact?.tags).toEqual([{ id: 't1', name: 'vip', color: '#fff' }]);
    expect(out.unread_count).toBe(2);
    // v3.2-d: `source` comes last, and only when the route passes one (WEBHOOK_SOURCE_ENABLED).
    const keys = ['id', 'contact_id', 'channel', 'status', 'assigned_agent_id', 'last_message_text', 'last_message_at', 'unread_count', 'created_at', 'updated_at', 'contact'];
    expect(Object.keys(out)).toEqual(keys);
    const source = { ad_id: null, ad_name: null, product_id: 'SKU', chat_link_id: null };
    expect(Object.keys(serializeConversation(conv, source))).toEqual([...keys, 'source']);
    expect(serializeConversation(conv, source).source).toEqual(source);
  });
});

describe('serializeMessage', () => {
  it('maps message_id → whatsapp_message_id and derives direction', () => {
    const inbound = {
      id: 'm1',
      conversation_id: 'conv1',
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'hello',
      message_id: 'wamid.123',
      status: 'delivered',
      created_at: '2026-01-01T00:00:00Z',
    } as unknown as Message;
    const outMsg = serializeMessage(inbound);
    expect(outMsg.direction).toBe('inbound');
    expect(outMsg.whatsapp_message_id).toBe('wamid.123');
    expect(outMsg).not.toHaveProperty('message_id');

    const agent = { ...inbound, sender_type: 'agent' } as unknown as Message;
    expect(serializeMessage(agent).direction).toBe('outbound');
  });

  it('keeps the inbox-only delivery times out of the public API', () => {
    const out = serializeMessage({
      id: 'm2', conversation_id: 'conv1', sender_type: 'agent', content_type: 'text', status: 'read', created_at: '2026-01-01T00:00:00Z',
      sent_at: '2026-01-01T00:00:01Z', delivered_at: '2026-01-01T00:00:02Z', read_at: '2026-01-01T00:00:03Z',
    } as unknown as Message);
    expect(out).not.toHaveProperty('sent_at');
    expect(out).not.toHaveProperty('delivered_at');
    expect(out).not.toHaveProperty('read_at');
  });
});

describe('serializeMessage deleted fields (v1.1-r)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const base = { id: 'm3', conversation_id: 'conv1', sender_type: 'customer', content_type: 'text', status: 'read', created_at: '2026-01-01T00:00:00Z' } as unknown as Message;
  it('adds them while the switch is on, and always for a marked message', () => {
    expect(serializeMessage(base)).not.toHaveProperty('deleted_by_customer_at');
    expect(serializeMessage({ ...base, deleted_by_customer_at: '2026-01-02T00:00:00Z' }))
      .toMatchObject({ content_text: null, deleted_by_customer_at: '2026-01-02T00:00:00Z', deleted_in_phone_app_at: null });
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    expect(serializeMessage(base)).toMatchObject({ deleted_by_customer_at: null, deleted_in_phone_app_at: null });
  });
});

// ============================================================
// Public API (v1) serializers for conversations + messages.
//
// The dashboard's `Conversation`/`Message` rows carry internal columns
// (account_id, user_id, sender_id) that shouldn't leak onto the public
// wire. These serializers project the stable public subset and rename
// the Meta id (`message_id` → `whatsapp_message_id`) to match the send
// endpoint's response vocabulary.
// ============================================================

import { DELETED_PREVIEW, isDeletedMessage, messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { HIDDEN_PREVIEW } from '@/lib/inbox/hidden-message';
import { conversationChannelOf } from '@/lib/inbox/inbox-scope';
import type { WebhookSource } from '@/lib/webhooks/source';
import type { Conversation, ConversationChannel, Message } from '@/types';

export interface ApiConversation {
  id: string;
  contact_id: string;
  /** whatsapp, instagram, webchat or messenger. */
  channel: ConversationChannel;
  status: string;
  assigned_agent_id: string | null;
  last_message_text: string | null;
  last_message_at: string | null;
  unread_count: number;
  created_at: string;
  updated_at: string;
  contact: {
    id: string;
    phone: string;
    name: string | null;
    email: string | null;
    company: string | null;
    tags: { id: string; name: string; color: string }[];
  } | null;
  /** v3.2-d: how the chat started; present only while WEBHOOK_SOURCE_ENABLED is on. */
  source?: WebhookSource;
}

export interface ApiMessage {
  id: string;
  conversation_id: string;
  direction: 'inbound' | 'outbound';
  sender_type: string;
  content_type: string;
  content_text: string | null;
  media_url: string | null;
  template_name: string | null;
  whatsapp_message_id: string | null;
  status: string;
  reply_to_message_id: string | null;
  interactive_reply_id: string | null;
  created_at: string;
  /** v1.1-r: present while WHATSAPP_MESSAGE_DELETE_ENABLED is on, and on every message already marked deleted. */
  deleted_by_customer_at?: string | null;
  deleted_in_phone_app_at?: string | null;
}

/**
 * Project a normalized `Conversation` (from `normalizeConversation`,
 * which has already flattened `contact.tags`) into the public shape.
 */
export function serializeConversation(conv: Conversation, source?: WebhookSource): ApiConversation {
  const c = conv.contact;
  return {
    id: conv.id,
    contact_id: conv.contact_id,
    channel: conversationChannelOf(conv),
    status: conv.status,
    assigned_agent_id: conv.assigned_agent_id ?? null,
    // v1.1-r: the newest message was deleted; the stored marker is for the inbox only.
    last_message_text: conv.last_message_text === DELETED_PREVIEW || conv.last_message_text === HIDDEN_PREVIEW ? null : conv.last_message_text ?? null,
    last_message_at: conv.last_message_at ?? null,
    unread_count: conv.unread_count ?? 0,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    contact: c
      ? {
          id: c.id,
          phone: c.phone,
          name: c.name ?? null,
          email: c.email ?? null,
          company: c.company ?? null,
          tags: (c.tags ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            color: t.color,
          })),
        }
      : null,
    ...(source ? { source } : {}),
  };
}

/** Project a `messages` row into the public shape. */
export function serializeMessage(m: Message): ApiMessage {
  return {
    id: m.id,
    conversation_id: m.conversation_id,
    // `customer` = inbound (from the contact); anything else is outbound.
    direction: m.sender_type === 'customer' ? 'inbound' : 'outbound',
    sender_type: m.sender_type,
    content_type: m.content_type,
    content_text: m.content_text ?? null,
    media_url: m.media_url ?? null,
    template_name: m.template_name ?? null,
    whatsapp_message_id: m.message_id ?? null,
    status: m.status,
    reply_to_message_id: m.reply_to_message_id ?? null,
    interactive_reply_id: m.interactive_reply_id ?? null,
    created_at: m.created_at,
    ...(messageDeleteEnabled() || isDeletedMessage(m)
      ? { deleted_by_customer_at: m.deleted_by_customer_at ?? null, deleted_in_phone_app_at: m.deleted_in_phone_app_at ?? null }
      : {}),
  };
}

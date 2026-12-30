// v1.2-w2: flows, automations, AI auto-reply, the API v1 start-flow and scheduled replies refuse a
// website chat at their entry (the WhatsApp send core refuses it again). v2.3-f: the same for Messenger.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const CONTACT = '00000000-0000-4000-8000-000000000002';
const CONVERSATION = '00000000-0000-4000-8000-000000000003';
const FLOW = '00000000-0000-4000-8000-000000000004';
const USER = '00000000-0000-4000-8000-000000000005';

const h = vi.hoisted(() => ({ channel: 'webchat', reads: [] as string[], tables: {} as Record<string, unknown> }));

function fakeDb() {
  return {
    from: (table: string) => {
      h.reads.push(table);
      const data = h.tables[table];
      const b: Record<string, unknown> = {};
      Object.assign(b, {
        select: () => b, eq: () => b, neq: () => b, in: () => b, is: () => b, order: () => b,
        limit: () => Object.assign(Promise.resolve({ data: Array.isArray(data) ? data : data ? [data] : [], error: null }), b),
        maybeSingle: async () => ({ data: Array.isArray(data) ? data[0] ?? null : data ?? null, error: null }),
        update: () => b, insert: () => b,
      });
      return b;
    },
  };
}
vi.mock('@/lib/flows/admin-client', () => ({ databaseAdmin: () => fakeDb() }));
vi.mock('@/lib/automations/admin-client', () => ({ databaseAdmin: () => fakeDb() }));
vi.mock('@/lib/whatsapp/bot-pause', () => ({ botRepliesPaused: async () => false, assertBotRepliesEnabled: async () => undefined }));
vi.mock('@/lib/db/prisma', async (original) => ({ ...(await original<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
  fn({ $queryRaw: async () => [{ channel: h.channel }], $executeRaw: async () => 0 }) }));

import { startEventRun, startFlowById, startTagAddedFlows } from '@/lib/flows/engine/start';
import { runAutomationById, runAutomationsForTrigger } from '@/lib/automations/engine';
import { autoReplyOn } from '@/lib/ai/auto-reply';
import { prepareStartFlow } from '@/lib/api/v1/start-flow';
import { findEntryFlow } from '@/lib/flows/engine/entry';
import { handleFlowContactEvent } from '@/lib/flows/contact-event-start';
import { flowSend } from '@/lib/flows/channel-send';
import { conversationChannelOf, conversationInboxPath, inboxRedirectTarget } from '@/lib/inbox/inbox-scope';
import { createScheduledReply, ScheduledReplyError } from '@/lib/inbox/scheduled-replies';
import type { DataClient } from '@/lib/data/types';

beforeEach(() => {
  h.reads = [];
  h.tables = {
    contacts: { id: CONTACT, blocked_at: null, opted_out_at: null, instagram_opted_out_at: null },
    conversations: { id: CONVERSATION, channel: 'webchat', whatsapp_config_id: null, contact_id: CONTACT, last_message_at: null },
    flows: { id: FLOW, account_id: ACCOUNT, status: 'active', channel_scope: 'all', published_version_id: null, user_id: USER },
    automations: { id: FLOW, account_id: ACCOUNT, is_active: true, channel: 'whatsapp', trigger_type: 'new_message_received' },
  };
});

describe('[SEC-01] website chat entry guards', () => {
  it('flows: explicit, tag and event starts refuse a web chat', async () => {
    const base = { accountId: ACCOUNT, userId: USER, contactId: CONTACT, conversationId: CONVERSATION,
      message: { kind: 'text' as const, text: '', meta_message_id: 'x' } };
    expect(await startFlowById({ ...base, flowId: FLOW, entryLimit: true })).toEqual({ outcome: 'unavailable' });
    expect(await startTagAddedFlows({ accountId: ACCOUNT, contactId: CONTACT, conversationId: CONVERSATION, tagId: FLOW, chainDepth: 0 }))
      .toEqual({ outcome: 'none' });
    expect(await startEventRun({ accountId: ACCOUNT, flowId: FLOW, contactId: CONTACT, conversationId: CONVERSATION, startKey: 'k' }))
      .toBe('unavailable');
    expect(h.reads).not.toContain('flow_runs');
  });

  it('[left-e] flows on website chat: explicit, tag and event starts are still refused', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_FLOWS_ENABLED', 'true');
    try {
      const base = { accountId: ACCOUNT, userId: USER, contactId: CONTACT, conversationId: CONVERSATION,
        message: { kind: 'text' as const, text: '', meta_message_id: 'x' } };
      expect(await startFlowById({ ...base, flowId: FLOW, entryLimit: true })).toEqual({ outcome: 'unavailable' });
      expect(await startTagAddedFlows({ accountId: ACCOUNT, contactId: CONTACT, conversationId: CONVERSATION, tagId: FLOW, chainDepth: 0 }))
        .toEqual({ outcome: 'none' });
      expect(await startEventRun({ accountId: ACCOUNT, flowId: FLOW, contactId: CONTACT, conversationId: CONVERSATION, startKey: 'k' })).toBe('unavailable');
      expect(h.reads).not.toContain('flow_runs');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('flows: the inbound entry flow lookup returns null without reading flows', async () => {
    const db = fakeDb() as unknown as Parameters<typeof findEntryFlow>[0];
    expect(await findEntryFlow(db, ACCOUNT, CONVERSATION, CONTACT, { kind: 'text', text: 'hi', meta_message_id: 'wc_x' } as Parameters<typeof findEntryFlow>[4],
      true, async () => '')).toBeNull();
    expect(h.reads).toEqual(['conversations']);
  });

  it('flows: a contact event on a web chat starts no run', async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
    try {
      expect(await handleFlowContactEvent(ACCOUNT, { kind: 'message_received', contactId: CONTACT, eventId: FLOW,
        at: Date.now(), conversationId: CONVERSATION })).toBe(0);
      expect(h.reads).not.toContain('flows');
      expect(h.reads).not.toContain('flow_runs');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('automations: a web chat is refused for explicit runs and trigger dispatch', async () => {
    expect(await runAutomationById({ accountId: ACCOUNT, automationId: FLOW, contactId: CONTACT,
      context: { conversation_id: CONVERSATION } })).toEqual({ outcome: 'unavailable' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await runAutomationsForTrigger({ accountId: ACCOUNT, channel: 'whatsapp', triggerType: 'new_message_received',
      contactId: CONTACT, context: { conversation_id: CONVERSATION } })).toBe(false);
    expect(warn).toHaveBeenCalledWith('[automations] conversation on another channel, refusing dispatch', CONVERSATION);
    expect(h.reads).not.toContain('automation_logs');
  });

  it('AI auto-reply is never on for a web chat while WEBCHAT_AI_ENABLED is off', () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    const config = { autoReplyEnabled: true, instagramAutoReplyEnabled: true, webchatAutoReplyEnabled: true } as Parameters<typeof autoReplyOn>[0];
    expect(autoReplyOn(config, 'webchat')).toBe(false);
    expect(autoReplyOn(config, 'whatsapp')).toBe(true);
    expect(autoReplyOn(config, 'instagram')).toBe(true);
    vi.unstubAllEnvs();
  });

  it('v1.5-i: a web chat needs the switch and the workspace switch; WhatsApp and Instagram are unchanged', () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    const on = { autoReplyEnabled: false, instagramAutoReplyEnabled: false, webchatAutoReplyEnabled: true } as Parameters<typeof autoReplyOn>[0];
    expect(autoReplyOn(on, 'webchat')).toBe(true);
    expect(autoReplyOn(on, 'whatsapp')).toBe(false);
    expect(autoReplyOn(on, 'instagram')).toBe(false);
    expect(autoReplyOn({ ...on, webchatAutoReplyEnabled: false }, 'webchat')).toBe(false);
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(autoReplyOn(on, 'webchat')).toBe(false);
    vi.unstubAllEnvs();
  });

  it('API v1 start-flow ignores web chats (a contact with only one ends in no_conversation)', async () => {
    h.tables.conversations = [{ id: CONVERSATION, channel: 'webchat', last_message_at: null }];
    expect(await prepareStartFlow(fakeDb() as unknown as DataClient, ACCOUNT, CONTACT, FLOW)).toEqual({ ok: false, reason: 'no_conversation' });
  });

  it('scheduled replies cannot be created on a web chat', async () => {
    await expect(createScheduledReply({ accountId: ACCOUNT, userId: USER, role: 'agent' },
      { conversationId: CONVERSATION, content: 'later', sendAt: new Date(Date.now() + 3_600_000) }))
      .rejects.toMatchObject({ constructor: ScheduledReplyError, code: 'invalid_request', status: 400 });
  });
});

describe('[SEC-01] Messenger entry guards (v2.3-f): a Messenger chat is never treated as WhatsApp', () => {
  beforeEach(() => { h.channel = 'messenger'; h.tables.conversations = { ...(h.tables.conversations as object), channel: 'messenger' }; });
  afterEach(() => { h.channel = 'webchat'; vi.unstubAllEnvs(); });

  it('no flow, automation or API start, with every switch on', async () => {
    for (const key of ['WEBCHAT_ENABLED', 'WEBCHAT_FLOWS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'MESSENGER_ENABLED']) vi.stubEnv(key, 'true');
    const message = { kind: 'text' as const, text: 'hi', meta_message_id: 'm_x' };
    expect(await startFlowById({ accountId: ACCOUNT, userId: USER, contactId: CONTACT, conversationId: CONVERSATION, message, flowId: FLOW, entryLimit: true }))
      .toEqual({ outcome: 'unavailable' });
    expect(await startTagAddedFlows({ accountId: ACCOUNT, contactId: CONTACT, conversationId: CONVERSATION, tagId: FLOW, chainDepth: 0 })).toEqual({ outcome: 'none' });
    expect(await startEventRun({ accountId: ACCOUNT, flowId: FLOW, contactId: CONTACT, conversationId: CONVERSATION, startKey: 'k' })).toBe('unavailable');
    const db = fakeDb() as unknown as Parameters<typeof findEntryFlow>[0];
    expect(await findEntryFlow(db, ACCOUNT, CONVERSATION, CONTACT, message as Parameters<typeof findEntryFlow>[4], true, async () => '')).toBeNull();
    expect(await handleFlowContactEvent(ACCOUNT, { kind: 'message_received', contactId: CONTACT, eventId: FLOW, at: Date.now(), conversationId: CONVERSATION })).toBe(0);
    expect(await runAutomationById({ accountId: ACCOUNT, automationId: FLOW, contactId: CONTACT, context: { conversation_id: CONVERSATION } }))
      .toEqual({ outcome: 'unavailable' });
    expect(await prepareStartFlow(fakeDb() as unknown as DataClient, ACCOUNT, CONTACT, FLOW)).toEqual({ ok: false, reason: 'no_conversation' });
    expect(h.reads).not.toContain('flow_runs');
    expect(h.reads).not.toContain('automation_logs');
  });

  it('no AI reply, no scheduled reply, and a flow step refuses before any send record', async () => {
    const config = { autoReplyEnabled: true, instagramAutoReplyEnabled: true, webchatAutoReplyEnabled: true } as Parameters<typeof autoReplyOn>[0];
    expect(autoReplyOn(config, 'messenger')).toBe(false);
    await expect(createScheduledReply({ accountId: ACCOUNT, userId: USER, role: 'agent' },
      { conversationId: CONVERSATION, content: 'later', sendAt: new Date(Date.now() + 3_600_000) })).rejects.toBeInstanceOf(ScheduledReplyError);
    await expect(flowSend({ account_id: ACCOUNT, conversation_id: CONVERSATION }, 'flow:x', { kind: 'text',
      args: { accountId: ACCOUNT, userId: USER, conversationId: CONVERSATION, contactId: CONTACT, text: 'hi' } } as unknown as Parameters<typeof flowSend>[2]))
      .rejects.toMatchObject({ code: 'channel_not_supported' });
    expect(h.reads).not.toContain('outbound_intents');
  });

  it('opens in the All view, never in the WhatsApp inbox', () => {
    expect(conversationChannelOf({ channel: 'messenger' })).toBe('messenger');
    expect(conversationInboxPath('messenger', ['whatsapp', 'instagram'], CONVERSATION)).toBe(`/inbox?c=${CONVERSATION}`);
    const search = new URLSearchParams({ c: CONVERSATION });
    expect(inboxRedirectTarget({ scope: 'all', enabled: ['whatsapp'], conversationChannel: 'messenger', search })).toBeNull();
    expect(inboxRedirectTarget({ scope: 'whatsapp', enabled: ['whatsapp'], conversationChannel: 'messenger', search })).toBe(`/inbox?c=${CONVERSATION}`);
  });
});

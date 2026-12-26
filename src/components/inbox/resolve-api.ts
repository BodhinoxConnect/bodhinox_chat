// v3.0-a: the inbox's calls to the resolve and archive routes. The thread and the row menu use them only while the list
// reports features.resolve_actions / features.archive.
import { authFetch } from '@/lib/auth/client';
import { closeResultOf, type CloseResult } from '@/components/inbox/close-reason-dialog';
import { createClient } from '@/lib/data/client';
import type { InboxFeatures } from '@/components/inbox/inbox-list-api';
import type { Conversation } from '@/types';

type ChatFields = Partial<Pick<Conversation, 'status'>> & { assigned_agent_id?: string | null };

async function saveFields(id: string, values: ChatFields): Promise<CloseResult> {
  try {
    const { data, error } = await createClient().from('conversations').update(values).eq('id', id).select('id');
    if (error) return closeResultOf(error.code);
    return Array.isArray(data) && data.length > 0 ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Saves fields of one chat. False also when no row was changed: a chat the member may no longer see is no error for the database. */
export const saveConversation = async (id: string, values: ChatFields): Promise<boolean> => (await saveFields(id, values)) === 'done';

/** Closing goes through the server: it runs what follows, or takes a closing reason (A04), which the plain save cannot carry. */
export const closesOnServer = (features: InboxFeatures | null | undefined): boolean => !!(features?.resolve_actions || features?.close_reasons);

export type ResolveAnswer = { ok: true; handedBack: boolean; conversation: Partial<Conversation> } | { ok: false; result: Exclude<CloseResult, 'done'> };

/** What a resolve through the server changed on the chat, or why it was refused. */
export async function resolveWithFollowUps(conversationId: string, closeReasonId: string | null = null): Promise<ResolveAnswer> {
  const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/resolve`, {
    method: 'POST',
    ...(closeReasonId ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ close_reason_id: closeReasonId }) } : {}),
  }).catch(() => null);
  const body = (await res?.json().catch(() => null)) as { handed_back?: boolean; assigned_agent_id?: string | null; bot_paused?: boolean; code?: string } | null;
  if (!res?.ok || !body) return { ok: false, result: closeResultOf(body?.code) };
  return {
    ok: true,
    handedBack: body.handed_back === true,
    conversation: {
      assigned_agent_id: body.assigned_agent_id ?? undefined, bot_paused: body.bot_paused === true,
      bot_paused_until: null, ai_autoreply_disabled: false,
    },
  };
}

/** Closes one chat, on the server where that is known to be needed. The plain save can be refused for want of a reason too: the inbox learns what is on only with its first list. */
export async function closeConversation(id: string, reasonId: string | null, features: InboxFeatures | null | undefined): Promise<ResolveAnswer> {
  if (reasonId || closesOnServer(features)) return resolveWithFollowUps(id, reasonId);
  const result = await saveFields(id, { status: 'closed' });
  return result === 'done' ? { ok: true, handedBack: false, conversation: {} } : { ok: false, result };
}

export type ArchiveAnswer = { ok: true; archived: boolean; archivedAt: string | null } | { ok: false; code: string | null };

export async function archiveConversation(conversationId: string, archived: boolean): Promise<ArchiveAnswer> {
  const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/archive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived }),
  }).catch(() => null);
  const body = (await res?.json().catch(() => null)) as { archived?: boolean; archived_at?: string | null; code?: string } | null;
  if (!res?.ok || !body) return { ok: false, code: body?.code ?? null };
  return { ok: true, archived: body.archived === true, archivedAt: body.archived_at ?? null };
}

/** An archived chat belongs only in the Archived view, any other chat only outside it. */
export const leavesArchiveList = (archived: boolean, filter: string | null): boolean => archived !== (filter === 'archived');

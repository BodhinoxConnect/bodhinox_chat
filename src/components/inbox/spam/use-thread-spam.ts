'use client';

// spam-a: spam and "Block on WhatsApp" for the open chat, shared by the More menu's items and the banner. Both parts
// are WhatsApp only and appear only while their own switch is on (features of GET /api/inbox/conversations).
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';
import type { BlockStatus } from '@/lib/whatsapp/user-block';
import type { Conversation } from '@/types';

/** A request takes seconds; while one runs its result is asked for this often. */
const POLL_MS = 3_000;

/** The refusals and failures with a text of their own; anything else reads "WhatsApp refused it". */
export const BLOCK_ERRORS = ['window_closed', 'limit_reached', 'rate_limited', 'self', 'not_allowed', 'not_connected',
  'in_progress', 'no_phone', 'no_number', 'disabled', 'suspended', 'meta_error'] as const;
export type BlockError = (typeof BLOCK_ERRORS)[number];
export const blockError = (code: string | null | undefined): BlockError =>
  BLOCK_ERRORS.find((known) => known === code) ?? 'meta_error';

/** Marked as spam, or taken out of it: whether the chat leaves the list that shows `filter` now. */
export const leavesList = (spam: boolean, filter: string | null): boolean => spam !== (filter === 'spam');

const post = (url: string, body: unknown) =>
  authFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export interface ThreadSpam {
  /** The parts that are on for this chat. */
  spamOn: boolean;
  blockOn: boolean;
  isSpam: boolean;
  reason: Conversation['spam_reason'];
  /** Null until it is known. */
  block: BlockStatus | null;
  busy: boolean;
  /** The question on screen, if any. */
  asking: 'block' | 'unblock' | null;
  ask: (action: 'block' | 'unblock' | null) => void;
  mark: (spam: boolean) => void;
  requestBlock: (action: 'block' | 'unblock') => void;
}

export function useThreadSpam(
  conversation: Conversation | null | undefined,
  features: { spam: boolean; whatsapp_block: boolean } | null | undefined,
  onPatch?: (conversationId: string, patch: Partial<Conversation>) => void,
): ThreadSpam {
  const t = useTranslations('Inbox.spam');
  const id = conversation?.id;
  const whatsapp = (conversation?.channel ?? 'whatsapp') === 'whatsapp';
  const spamOn = Boolean(id && features?.spam && whatsapp);
  const blockOn = Boolean(id && features?.whatsapp_block && whatsapp);
  const [loaded, setLoaded] = useState<{ id: string; status: BlockStatus } | null>(null);
  const [asking, ask] = useState<'block' | 'unblock' | null>(null);
  const [busy, setBusy] = useState(false);

  const block = blockOn && loaded && loaded.id === id ? loaded.status : null;
  const running = block?.state === 'blocking' || block?.state === 'unblocking';

  useEffect(() => {
    if (!id || !blockOn) return;
    let live = true;
    const read = () =>
      authFetch(`/api/inbox/whatsapp-block?conversation_id=${encodeURIComponent(id)}`, { cache: 'no-store' })
        .then(async (res) => {
          if (live && res.ok) setLoaded({ id, status: (await res.json()) as BlockStatus });
        })
        .catch(() => undefined);
    if (!running) void read();
    const timer = running ? setInterval(() => void read(), POLL_MS) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id, blockOn, running]);

  const mark = useCallback(async (spam: boolean) => {
    if (!id || busy) return;
    setBusy(true);
    try {
      const res = await post('/api/inbox/spam', { conversation_id: id, action: spam ? 'mark' : 'unmark' });
      if (!res.ok) throw new Error('spam');
      const { reopened } = (await res.json().catch(() => ({}))) as { reopened?: true };
      onPatch?.(id, spam
        ? { spam_at: new Date().toISOString(), spam_reason: 'manual', unread_count: 0 }
        : { spam_at: null, spam_reason: null, ...(reopened ? { status: 'open' as const } : {}) });
      toast.success(t(spam ? 'marked' : 'cleared'));
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(false);
    }
  }, [id, busy, onPatch, t]);

  const requestBlock = useCallback(async (action: 'block' | 'unblock') => {
    if (!id || busy) return;
    setBusy(true);
    try {
      const res = await post('/api/inbox/whatsapp-block', { conversation_id: id, action });
      const body = (await res.json().catch(() => null)) as { state?: BlockStatus['state']; code?: string } | null;
      if (res.ok && body?.state) setLoaded({ id, status: { state: body.state, error_code: null } });
      else toast.error(res.status === 409 ? t(`blockErrors.${blockError(body?.code)}`) : t('actionFailed'));
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(false);
      ask(null);
    }
  }, [id, busy, t]);

  return {
    spamOn, blockOn, isSpam: spamOn && Boolean(conversation?.spam_at), reason: conversation?.spam_reason, block, busy, asking,
    ask, mark: (spam) => void mark(spam), requestBlock: (action) => void requestBlock(action),
  };
}

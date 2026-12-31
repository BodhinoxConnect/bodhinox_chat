import type { Message } from '@/types';
import { isContactCards } from '@/lib/whatsapp/contact-cards';

export const TEMP_MESSAGE_PREFIX = 'temp-';
export const RESYNC_MATCH_WINDOW_MS = 2 * 60_000;

let tempCounter = 0;

export function newTempMessageId(now: number = Date.now()): string {
  tempCounter += 1;
  return `${TEMP_MESSAGE_PREFIX}${now}-${tempCounter}`;
}

export function isTempMessage(message: Pick<Message, 'id'>): boolean {
  return message.id.startsWith(TEMP_MESSAGE_PREFIX);
}

function createdAtMs(message: Pick<Message, 'created_at'>): number {
  return new Date(message.created_at).getTime();
}

function isPendingTemp(message: Message): boolean {
  return isTempMessage(message) && message.status !== 'failed';
}

function sameOutgoingContent(temp: Message, row: Message, comparePayload = true): boolean {
  return (
    row.sender_type === 'agent' &&
    temp.sender_type === row.sender_type &&
    temp.conversation_id === row.conversation_id &&
    temp.content_type === row.content_type &&
    (temp.content_text ?? '') === (row.content_text ?? '') &&
    (!comparePayload || (temp.media_url ?? '') === (row.media_url ?? '')) &&
    (temp.template_name ?? '') === (row.template_name ?? '') &&
    (!comparePayload || (temp.reply_to_message_id ?? '') === (row.reply_to_message_id ?? '')) &&
    // A bubble shown before the send has no payload (undefined); the stored row has null.
    // Contact cards are read again on the server (number, wa_id), so their names above decide.
    (!comparePayload || (isContactCards(temp.interactive_payload) && isContactCards(row.interactive_payload)) ||
      JSON.stringify(temp.interactive_payload ?? null) === JSON.stringify(row.interactive_payload ?? null)) &&
    Math.abs(createdAtMs(row) - createdAtMs(temp)) <= RESYNC_MATCH_WINDOW_MS
  );
}

/**
 * Instagram's echo of a message the business sent, stored by the webhook as an agent row marked
 * interactive_payload.ig.external_echo (a reply typed in the Instagram app, or our own send's echo); Messenger's under `messenger`.
 */
export function isExternalEcho(message: Pick<Message, 'sender_type' | 'interactive_payload'>): boolean {
  const payload = message.interactive_payload as { ig?: { external_echo?: unknown }; messenger?: { external_echo?: unknown } } | null | undefined;
  return message.sender_type === 'agent' && (payload?.ig?.external_echo === true || payload?.messenger?.external_echo === true);
}

export function applyRealtimeInsert(prev: Message[], row: Message): Message[] {
  const existing = prev.find((m) => m.id === row.id);
  if (existing) {
    if (
      Object.entries(row).every(
        ([key, value]) => existing[key as keyof Message] === value
      )
    )
      return prev;
    return prev.map((m) => (m.id === row.id ? { ...m, ...row } : m));
  }
  // The echo of a reply still sending here can arrive before the send returns; the send's own row
  // replaces it on the server, so it is not shown beside the "Sending…" bubble. (Media and reply-to
  // are not compared: the echo carries Meta's CDN URL and no reply link.)
  if (isExternalEcho(row) && prev.some((m) => isPendingTemp(m) && m.status === 'sending' && sameOutgoingContent(m, row, false)))
    return prev;
  const tempIndex = prev.findIndex(
    (m) => isPendingTemp(m) && sameOutgoingContent(m, row)
  );
  const withoutMatchedTemp =
    tempIndex >= 0 ? prev.filter((_, i) => i !== tempIndex) : prev;
  return [...withoutMatchedTemp, row];
}

export function confirmedSendUpdate(response: unknown): Partial<Message> {
  const messageId = (response as { message_id?: unknown } | null)?.message_id;
  return typeof messageId === 'string' && messageId
    ? { status: 'sent', id: messageId }
    : { status: 'sent' };
}

export function applyMessageUpdate(
  prev: Message[],
  id: string,
  updates: Partial<Message>
): Message[] {
  const nextId = updates.id;
  if (nextId && nextId !== id && prev.some((m) => m.id === nextId)) {
    return prev.filter((m) => m.id !== id);
  }
  return prev.map((m) => (m.id === id ? { ...m, ...updates } : m));
}

function unmatchedTemps(temps: Message[], fetched: Message[]): Message[] {
  const consumed = new Set<string>();
  return temps.filter((temp) => {
    if (temp.status === 'failed') return true;
    const tempAt = createdAtMs(temp);
    const match = fetched.find(
      (row) =>
        !consumed.has(row.id) &&
        sameOutgoingContent(temp, row) &&
        createdAtMs(row) >= tempAt - RESYNC_MATCH_WINDOW_MS
    );
    if (!match) return true;
    consumed.add(match.id);
    return false;
  });
}

export function mergeFetchedPage(
  prev: Message[],
  fetched: Message[],
  conversationId: string
): Message[] {
  const local = prev.filter((m) => m.conversation_id === conversationId);
  const temps = local.filter(isTempMessage);
  const localReal = local.filter((m) => !isTempMessage(m));
  if (fetched.length === 0) {
    return [...localReal, ...unmatchedTemps(temps, fetched)];
  }

  const fetchedIds = new Set(fetched.map((m) => m.id));
  const oldestFetched = createdAtMs(fetched[0]);
  const newestFetched = createdAtMs(fetched[fetched.length - 1]);
  const overlapsLocal = localReal.some((m) => fetchedIds.has(m.id));

  const olderKept = overlapsLocal
    ? localReal.filter(
        (m) => !fetchedIds.has(m.id) && createdAtMs(m) < oldestFetched
      )
    : [];
  const newerKept = localReal.filter(
    (m) => !fetchedIds.has(m.id) && createdAtMs(m) > newestFetched
  );

  return [
    ...olderKept,
    ...fetched,
    ...newerKept,
    ...unmatchedTemps(temps, fetched),
  ];
}

export function prependOlderMessages(
  prev: Message[],
  older: Message[]
): Message[] {
  const known = new Set(prev.map((m) => m.id));
  const fresh = older.filter((m) => !known.has(m.id));
  return fresh.length === 0 ? prev : [...fresh, ...prev];
}

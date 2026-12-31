// Safe resend for POST /api/whatsapp/send: an optional `client_request_id` (UUID) per member. The first request with an
// id writes a send_requests row before anything is sent; every repeat is answered from that row, so one id never sends
// twice. Server only (worker role). Rows go after 31 days (data-retention.ts), later than a finished outbound intent.
//   sent                -> 200 with the first message id and `repeated: true`
//   refused             -> the first refusal again (status, code, meta_code), nothing is tried again. A certain refusal
//                          is a 4xx, or a 502 with Meta's code; any other 5xx may have been sent
//   claimed, uncertain  -> 409 send_uncertain; `claimed` is a first try still running, or one whose process died.
//                          When its outbound intent says the provider accepted the message, it is `sent` instead.
//   another body        -> 409 request_id_reused
// A 5xx before anything could be sent (no outbound intent) removes the row, so the same id can really try again.
// Forms (message_type 'form') are not handled here: their own intent already holds the id (whatsapp/forms/send.ts), and
// the inbox form dialog reads a 409 with a code as "nothing was sent". A Messenger chat neither: its composer makes the
// message row from the id (messenger/composer-send.ts), and the inbox already sends one with every Messenger message.
import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api.send');
const tChat = getT('Validation.commerceSend');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export interface SendRequestClaim { accountId: string; userId: string; requestId: string }

export interface StoredAnswer {
  answer: NextResponse;
  /** WhatsApp only: the message reached the customer but is not in the chat. The route saves it, then answers. */
  unstored?: { claim: SendRequestClaim; conversationId: string; requestKey: string };
}

type StoredRequest = {
  body_hash: string; status: 'claimed' | 'sent' | 'refused' | 'uncertain'; message_id: string | null;
  http_status: number | null; error_code: string | null; meta_code: string | null;
  conversation_id: string | null; channel: string | null;
  intent_status: string | null; intent_mid: string | null; intent_settled: boolean | null;
  stored_id: string | null; stored_mid: string | null; stored_status: string | null;
};

/** The same value with object keys in one order, so a repeat may list its fields in another order. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, v]) => [key, ordered(v)]));
}

export function sendRequestHash(body: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(ordered({ ...body, client_request_id: undefined }))).digest('hex');
}

type Member = { accountId: string; userId: string };

/** The request's id and body hash (a forward's names its message); null without a client_request_id or for a form; an answer when the id is no UUID. */
function requestOf(body: Record<string, unknown> | null): { requestId: string; hash: string } | { answer: NextResponse } | null {
  const raw = body?.client_request_id;
  // A forward drops message_type, so it is never a form.
  if (!body || raw === undefined || raw === null || (body.message_type === 'form' && body.forward_message_id === undefined)) return null;
  // Refused, not ignored: the caller counts on the id.
  if (typeof raw !== 'string' || !UUID.test(raw))
    return { answer: NextResponse.json({ error: t('requestIdInvalid'), code: 'bad_request' }, { status: 400 }) };
  return { requestId: raw.toLowerCase(), hash: sendRequestHash(body) };
}

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The request row with what its outbound intent and the chat say about it. */
async function readRequest(tx: TenantTransaction, { accountId, userId, requestId }: SendRequestClaim): Promise<StoredRequest | undefined> {
  const rows = await tx.$queryRaw<StoredRequest[]>`SELECT r.body_hash, r.status, r.message_id::text AS message_id, r.http_status,
      r.error_code, r.meta_code, r.conversation_id::text AS conversation_id, c.channel,
      i.status AS intent_status, i.mid AS intent_mid, i.settled AS intent_settled,
      m.id::text AS stored_id, m.message_id AS stored_mid, m.status AS stored_status
    FROM send_requests r
    LEFT JOIN conversations c ON c.account_id=r.account_id AND c.id=r.conversation_id
    LEFT JOIN LATERAL (SELECT o.status, COALESCE(o.result->>'id', o.result->>'messageId') AS mid, o.updated_at < now() - interval '1 minute' AS settled
      FROM outbound_intents o WHERE o.account_id=r.account_id
        AND o.idempotency_key=concat(r.account_id, ':inbox:', r.conversation_id, ':', r.user_id, ':', r.client_request_id)) i ON true
    LEFT JOIN LATERAL (SELECT x.id, x.message_id, x.status FROM messages x
      WHERE x.account_id=r.account_id AND x.conversation_id=r.conversation_id AND (x.id=r.message_id OR x.message_id=i.mid)
      ORDER BY (x.id IS NOT DISTINCT FROM r.message_id) DESC LIMIT 1) m ON true
    WHERE r.account_id=${accountId}::uuid AND r.user_id=${userId}::uuid AND r.client_request_id=${requestId}::uuid`;
  return rows.at(0);
}

/**
 * The answer of a request id that was used before; null when it is new (or there is none), so the send goes on. Called
 * before the rate limit and the support block: a 429 or 403 on a repeat would read as "not sent" after an unclear try.
 */
export async function findSendRequest(member: Member, body: Record<string, unknown> | null): Promise<StoredAnswer | null> {
  const request = requestOf(body);
  if (!request || 'answer' in request) return request;
  const claim = { ...member, requestId: request.requestId };
  const row = await worker(member.accountId, (tx) => readRequest(tx, claim));
  return row ? storedAnswer(claim, row, request.hash) : null;
}

/**
 * Null: the body has no client_request_id (or is a form, or goes to a Messenger chat), so the send goes on as always. `claim`: this request is the
 * first with its id; send, then pass the answer to settleSendRequest. `answer`: return it and send nothing.
 */
export async function claimSendRequest(member: Member, body: Record<string, unknown> | null):
  Promise<{ claim: SendRequestClaim } | { answer: NextResponse } | null> {
  const request = requestOf(body);
  if (!request || 'answer' in request) return request;
  const { accountId, userId } = member;
  const { requestId, hash } = request;
  const claim = { accountId, userId, requestId };
  const conversationId = typeof body?.conversation_id === 'string' && UUID.test(body.conversation_id) ? body.conversation_id : null;

  const stored = await worker(accountId, async (tx) => {
    const [chat] = await tx.$queryRaw<{ channel: string }[]>`SELECT channel FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    if (chat?.channel === 'messenger') return 'messenger' as const;
    // A concurrent repeat waits here for the first insert to commit, then finds its row.
    const claimed = await tx.$executeRaw`INSERT INTO send_requests(account_id,user_id,client_request_id,conversation_id,body_hash)
      VALUES(${accountId}::uuid,${userId}::uuid,${requestId}::uuid,
        (SELECT id FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid),${hash})
      ON CONFLICT (account_id,user_id,client_request_id) DO NOTHING`;
    return claimed ? 'claimed' as const : readRequest(tx, claim);
  });

  if (stored === 'messenger') return null;
  if (stored === 'claimed') return { claim };
  // Removed between the two statements: its outcome is not known here, so it is not sent.
  if (!stored) return { answer: uncertainAnswer(null, false) };
  return { answer: (await storedAnswer(claim, stored, hash)).answer };
}

/** A send by contact_id: the chat it goes to, known only now. Recorded before the send, so a repeat finds its intent. */
export async function noteSendConversation(claim: SendRequestClaim, conversationId: string): Promise<void> {
  await worker(claim.accountId, (tx) => tx.$executeRaw`UPDATE send_requests SET conversation_id=${conversationId}::uuid
    WHERE account_id=${claim.accountId}::uuid AND user_id=${claim.userId}::uuid AND client_request_id=${claim.requestId}::uuid`);
}

/** Records that a first try without a known outcome was sent. */
const recordSent = (tx: TenantTransaction, claim: SendRequestClaim, messageId: string) => tx.$executeRaw`UPDATE send_requests
  SET status='sent', message_id=${messageId}::uuid WHERE account_id=${claim.accountId}::uuid AND user_id=${claim.userId}::uuid
    AND client_request_id=${claim.requestId}::uuid AND status IN ('claimed','uncertain')`;

/** The repeat's answer once the route saved the message of an `unstored` first try. */
export async function recordedSendAnswer(claim: SendRequestClaim, messageId: string, providerId: string): Promise<NextResponse> {
  await worker(claim.accountId, (tx) => recordSent(tx, claim, messageId));
  return sentAnswer('whatsapp', messageId, providerId);
}

function sentAnswer(channel: string | null, messageId: string | null, providerId: string | null): NextResponse {
  return NextResponse.json({ success: true, message_id: messageId,
    ...(providerId ? { [channel === 'instagram' ? 'provider_message_id' : 'whatsapp_message_id']: providerId } : {}), repeated: true },
  { headers: NO_STORE });
}

/** `listed`: an open outbound intent holds the send, so an admin finds it under Needs review; else only the chat can tell. */
function uncertainAnswer(messageId: string | null, listed: boolean): NextResponse {
  return NextResponse.json({ error: listed ? t('uncertain') : tChat('uncertain'), code: 'send_uncertain', ...(messageId ? { message_id: messageId } : {}) },
    { status: 409, headers: NO_STORE });
}

async function storedAnswer(claim: SendRequestClaim, row: StoredRequest, hash: string): Promise<StoredAnswer> {
  if (row.body_hash !== hash)
    return { answer: NextResponse.json({ error: t('requestIdReused'), code: 'request_id_reused' }, { status: 409, headers: NO_STORE }) };
  if (row.status === 'refused' && row.http_status) return { answer: refusedAnswer(row) };
  const messageId = row.stored_id ?? row.message_id;
  if (row.status === 'sent') return { answer: sentAnswer(row.channel, messageId, row.stored_mid ?? row.intent_mid) };
  // Accepted by the provider (or marked as sent under Needs review), but the first try ended before it could record that.
  if (row.intent_status !== 'accepted')
    return { answer: uncertainAnswer(messageId, row.intent_status === 'unknown' || row.intent_status === 'dispatching') };
  const { conversation_id: conversationId, intent_mid: mid } = row;
  if (messageId) await worker(claim.accountId, async (tx) => {
    if (row.channel === 'instagram' && row.stored_status === 'sending' && conversationId && mid) {
      const { markInstagramSent } = await import('@/lib/instagram/composer-send');
      await markInstagramSent(tx, { accountId: claim.accountId, conversationId, messageId, mid });
    }
    await recordSent(tx, claim, messageId);
  });
  const answer = sentAnswer(row.channel, messageId, row.stored_mid ?? mid);
  // Not within a minute: the first try may be about to save it.
  return row.channel === 'whatsapp' && !messageId && conversationId && mid && row.intent_settled
    ? { answer, unstored: { claim, conversationId, requestKey: `${claim.userId}:${claim.requestId}` } } : { answer };
}

function refusedAnswer(row: StoredRequest): NextResponse {
  // A repeat always has `code`: some first refusals (an unknown chat) have only a text.
  const message = t('refusedBefore'), code = row.error_code ?? 'send_refused';
  const metaCode = row.meta_code ? { meta_code: Number(row.meta_code) } : {};
  // Instagram and website chat answer { error: <code>, message }; WhatsApp answers { error: <text>, code }.
  return NextResponse.json(row.channel === 'instagram' || row.channel === 'webchat'
    ? { error: code, message, code, ...metaCode, ...(row.message_id ? { message_id: row.message_id } : {}) }
    : { error: message, code, ...metaCode },
  { status: row.http_status!, headers: NO_STORE });
}

const UNCERTAIN = new Set(['send_uncertain', 'delivery_uncertain']);

/**
 * Records how the claimed request ended. A 5xx is a refusal only as 'meta_error', which a keyed send reports only for the
 * provider's own refusal of the whole message; anything else that is not clearly "sent" or "refused" is uncertain. If the
 * record itself fails, the row stays 'claimed', which also never sends again.
 */
export async function settleSendRequest(claim: SendRequestClaim, response: Response): Promise<void> {
  try {
    const body = (await response.clone().json().catch(() => null) ?? {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code
      : typeof body.error === 'string' && typeof body.message === 'string' ? body.error : null;
    const { status: http } = response;
    const status = response.ok && body.success === true ? 'sent'
      : code && UNCERTAIN.has(code) ? 'uncertain'
        : (http >= 400 && http < 500) || code === 'meta_error' ? 'refused' : 'uncertain';
    const refused = status === 'refused';
    const messageId = typeof body.message_id === 'string' && UUID.test(body.message_id) ? body.message_id : null;
    const errorCode = refused && code && /^[a-z0-9_]{1,64}$/.test(code) ? code : null;
    const metaCode = refused && Number.isSafeInteger(body.meta_code) ? String(body.meta_code) : null;
    await worker(claim.accountId, async (tx) => {
      // Every WhatsApp and Instagram send goes through its outbound intent, so a server fault without one came before
      // anything could be sent. A website chat reply has no intent: its fault stays uncertain.
      if (http >= 500 && await tx.$executeRaw`DELETE FROM send_requests r
        WHERE r.account_id=${claim.accountId}::uuid AND r.user_id=${claim.userId}::uuid AND r.client_request_id=${claim.requestId}::uuid AND r.status='claimed'
          AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id=r.account_id AND c.id=r.conversation_id AND c.channel='webchat')
          AND NOT EXISTS (SELECT 1 FROM outbound_intents o WHERE o.account_id=r.account_id
            AND o.idempotency_key=concat(r.account_id, ':inbox:', r.conversation_id, ':', r.user_id, ':', r.client_request_id))`) return;
      await tx.$executeRaw`UPDATE send_requests
        SET status=${status}, message_id=COALESCE(${messageId}::uuid, message_id), http_status=${refused ? http : null}::int, error_code=${errorCode}, meta_code=${metaCode}
        WHERE account_id=${claim.accountId}::uuid AND user_id=${claim.userId}::uuid
          AND client_request_id=${claim.requestId}::uuid AND status='claimed'`;
    });
  } catch (error) {
    console.error('[send] request outcome not recorded:', error instanceof Error ? error.name : 'unknown');
  }
}

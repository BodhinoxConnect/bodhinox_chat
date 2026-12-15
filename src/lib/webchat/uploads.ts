// V1.2 website chat (v1.2-w3): a visitor's file upload (POST /api/public/webchat/<key>/uploads).
// Off by default per widget (web_widgets.settings.visitor_uploads). Server only; nothing here logs
// content, names, tokens or IPs.
//
// The route has already checked the switch, key, Origin, Content-Length (at most 5 MB), the widget
// gate, the bearer token's presence and the per-IP limit, read the body through a counting reader
// and sniffed its type from its first bytes (PNG, JPEG, GIF, WEBP or PDF; the client's type is never
// used). Then, here:
//   (a) a read transaction: the widget still serves and still allows uploads, the token is a visitor
//       of it (else 401), per-visitor and per-widget limits, and a repeated client_message_id answers
//       with the stored message without storing anything;
//   (b) the object goes to chat-media under account-<id>/webchat/<visitor>/<client message id>.<ext>
//       (worker, checked against the plan's storage like a member's upload: visitors are anonymous, so a
//       full workspace refuses them as uploads_off and nothing is stored);
//   (c) the message is stored and inbound.actions queued in one transaction (ingestWebchatMessage)
//       before the route answers 201;
//   (d) if (c) fails, the object is removed again (best effort) unless a message already uses it.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import { putMedia, removeMedia } from '@/lib/storage/server';
import type { RateLimitResult } from '@/lib/rate-limit';
import { cleanUploadName, webchatFileAllowed, webchatFileExt, type WebchatFileMime } from './capabilities';
import { findVisitor, ingestWebchatMessage, recheckWidget, requireDetails, WebchatPublicError, WebchatRateLimited } from './ingest';
import { WebchatBusy } from './write-gate';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_MEDIA = 'chat-media';

/** Most visitor uploads one process handles at once; more get WebchatBusy (503 with Retry-After). */
export const MAX_CONCURRENT_UPLOADS = 3;
let activeUploads = 0;

/** IPs with an upload running in this process (memory only, never logged). */
const uploadingIps = new Set<string>();

/** The whole file must arrive in this time, so a client that trickles bytes frees its slot. */
export const UPLOAD_BODY_TIMEOUT_MS = 30_000;

/**
 * Runs `work` in one of the process's upload slots, or throws WebchatBusy when all are taken or this
 * IP already has an upload running (so one address never holds every slot).
 */
export async function withUploadSlot<T>(ip: string, work: () => Promise<T>): Promise<T> {
  if (activeUploads >= MAX_CONCURRENT_UPLOADS || uploadingIps.has(ip)) throw new WebchatBusy();
  activeUploads += 1;
  uploadingIps.add(ip);
  try {
    return await work();
  } finally {
    activeUploads -= 1;
    uploadingIps.delete(ip);
  }
}

interface UploadRef { accountId: string; widgetId: string }

async function uploadVisitor(tx: TenantTransaction, ref: UploadRef, tokenHash: string) {
  const widget = await recheckWidget(tx, ref);
  if (!widget.visitorUploads) throw new WebchatPublicError('uploads_off');
  const visitor = await findVisitor(tx, ref, tokenHash, false);
  if (!visitor) throw new WebchatPublicError('unauthorized');
  // v1.2-w5: refused before a slot, the body or the object store is used (ingest checks again).
  await requireDetails(tx, ref, visitor, widget.prechatForm);
  return visitor;
}

/** Before a slot is taken and the body read: the widget takes uploads and the token is a visitor of it. */
export async function checkUploadVisitor(ref: UploadRef, tokenHash: string): Promise<void> {
  await withTenant({ accountId: ref.accountId, role: 'owner' }, (tx) => uploadVisitor(tx, ref, tokenHash), getWorkerPrisma());
}

export interface WebchatUploadInput {
  accountId: string;
  widgetId: string;
  tokenHash: string;
  clientMessageId: string;
  bytes: Uint8Array;
  /** The sniffed type (sniffWebchatFile), never the client's header. */
  mime: WebchatFileMime;
  /** The visitor's file name (X-File-Name), cleaned here. */
  rawName: string | null;
  /** Per-visitor and per-widget limits, run once the token matched a visitor and before any write. */
  limit?: () => Promise<RateLimitResult | null>;
}

export async function ingestWebchatUpload(input: WebchatUploadInput): Promise<{ messageId: string; at: Date; duplicate: boolean }> {
  if (!UUID.test(input.clientMessageId)) throw new WebchatPublicError('invalid');
  const allowed = webchatFileAllowed(input.mime, input.bytes.byteLength, 'visitor');
  if (!allowed.ok) throw new WebchatPublicError('unsupported_type');
  const clientMessageId = input.clientMessageId.toLowerCase();
  const ref = { accountId: input.accountId, widgetId: input.widgetId };
  const context = { accountId: input.accountId, role: 'owner' as const };

  // (a)
  const pre = await withTenant(context, async (tx) => {
    const visitor = await uploadVisitor(tx, ref, input.tokenHash);
    const limited = input.limit ? await input.limit() : null;
    if (limited) throw new WebchatRateLimited(limited);
    const [existing] = visitor.contact_id ? await tx.$queryRaw<{ id: string; created_at: Date }[]>`
      SELECT m.id::text AS id, m.created_at FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE m.account_id=${input.accountId}::uuid AND c.contact_id=${visitor.contact_id}::uuid AND c.channel='webchat'
        AND c.web_widget_id=${input.widgetId}::uuid AND m.message_id=${`wc_${clientMessageId}`}` : [];
    return { visitorId: visitor.id, existing: existing ?? null };
  }, getWorkerPrisma());
  if (pre.existing) return { messageId: pre.existing.id, at: pre.existing.created_at, duplicate: true };

  // (b)
  const path = `account-${input.accountId.toLowerCase()}/webchat/${pre.visitorId.toLowerCase()}/${clientMessageId}.${webchatFileExt(input.mime)}`;
  try {
    await putMedia(context, CHAT_MEDIA, path, input.bytes, input.mime, true, true, true);
  } catch (error) {
    // The workspace's storage is full (the team gets the usual usage notice): to a visitor, no uploads.
    if (error instanceof PlanLimitError) throw new WebchatPublicError('uploads_off');
    throw error;
  }
  const mediaUrl = mediaObjectUrl(CHAT_MEDIA, path);

  // (c)
  try {
    return await ingestWebchatMessage({
      ...ref, tokenHash: input.tokenHash, clientMessageId, requireUploads: true,
      content: { kind: 'file', contentType: allowed.type, mediaUrl, mediaType: input.mime, name: cleanUploadName(input.rawName, input.mime) },
    });
  } catch (error) {
    // (d) Only when no message carries the object (a concurrent retry of the same message may own it).
    await withTenant(context, (tx) => tx.$queryRaw<{ used: boolean }[]>`SELECT EXISTS(SELECT 1 FROM messages
        WHERE account_id=${input.accountId}::uuid AND message_id=${`wc_${clientMessageId}`} AND media_url=${mediaUrl}) AS used`, getWorkerPrisma())
      .then(async ([row]) => { if (!row?.used) await removeMedia(context, CHAT_MEDIA, path, true); })
      .catch(() => console.warn('[webchat] upload cleanup failed'));
    throw error;
  }
}

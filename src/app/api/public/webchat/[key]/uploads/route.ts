// POST /api/public/webchat/<key>/uploads?client_message_id=<uuid>  a visitor's file (v1.2-w3).
//   Raw body = the file (PNG, JPEG, WEBP, GIF or PDF, at most 5 MB), optional X-File-Name header
//   (URI-encoded), bearer visitor token. Off by default per widget (settings.visitor_uploads).
//   201 { id, at, duplicate:false }; a repeated client_message_id 200 { ..., duplicate:true } and
//   nothing stored. Refusals, code-only: 400 invalid, 401 unauthorized, 403 uploads_off (also when the
//   workspace's storage is full), 408 timeout (the body must arrive within 30 s), 411 length_required, 413 too_large, 415 unsupported_type (the type comes from the file's first
//   bytes, never from a header), 429 too_many, 503 busy.
//   Order: switch, key, IP burst, Origin, Content-Length, widget gate, upload setting, token, per-IP
//   limit, the token against the visitors, a per-process slot (one per IP), then the body is read
//   through a counting reader with a deadline. Off: 404 first thing.
import { assertOrigin } from '@/lib/auth/csrf';
import { requestIpKey } from '@/lib/auth/request-ip';
import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { sniffWebchatFile, WEBCHAT_VISITOR_MAX } from '@/lib/webchat/capabilities';
import { limitUploadIp, limitUploadVisitor } from '@/lib/webchat/limits';
import { widgetGate } from '@/lib/webchat/public-config';
import { checkUploadVisitor, ingestWebchatUpload, UPLOAD_BODY_TIMEOUT_MS, withUploadSlot } from '@/lib/webchat/uploads';
import { bearerToken, visitorTokenHash } from '@/lib/webchat/visitor-token';
import { guard, json, notFound, publicError, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fileName(request: Request): string | null {
  const raw = request.headers.get('x-file-name');
  if (!raw || raw.length > 1024) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function POST(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    assertOrigin(request);
    const lengthHeader = request.headers.get('content-length');
    if (lengthHeader === null || !/^\d{1,9}$/.test(lengthHeader)) return json({ code: 'length_required' }, 411);
    const length = Number(lengthHeader);
    if (length > WEBCHAT_VISITOR_MAX) return json({ code: 'too_large' }, 413);
    if (length === 0) return json({ code: 'invalid' }, 400);
    const clientMessageId = new URL(request.url).searchParams.get('client_message_id');
    if (!clientMessageId || !UUID.test(clientMessageId)) return json({ code: 'invalid' }, 400);
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    if (!gate.visitorUploads) return json({ code: 'uploads_off' }, 403);
    const token = bearerToken(request);
    if (!token) return json({ code: 'unauthorized' }, 401);
    // Per IP first and alone; per visitor and per widget only once the token matched a visitor.
    const limited = await limitUploadIp(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const tokenHash = visitorTokenHash(token);
    // Only a known visitor of a widget that takes uploads gets a slot and has its body read.
    await checkUploadVisitor({ accountId: gate.accountId, widgetId: gate.widgetId }, tokenHash);
    const stored = await withUploadSlot(requestIpKey(request), async () => {
      const bytes = await readBoundedBody(request, WEBCHAT_VISITOR_MAX, UPLOAD_BODY_TIMEOUT_MS);
      const mime = sniffWebchatFile(bytes);
      if (!mime) return null;
      return ingestWebchatUpload({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash, clientMessageId,
        bytes, mime, rawName: fileName(request), limit: () => limitUploadVisitor(gate.widgetId, tokenHash) });
    });
    if (!stored) return json({ code: 'unsupported_type' }, 415);
    return json({ id: stored.messageId, at: stored.at.toISOString(), duplicate: stored.duplicate }, stored.duplicate ? 200 : 201);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json({ code: 'too_large' }, 413);
    if (error instanceof BodyTimeoutError) return json({ code: 'timeout' }, 408);
    return publicError(error, 'upload');
  }
}

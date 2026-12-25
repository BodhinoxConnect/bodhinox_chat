// GET /api/public/webchat/<key>/media/<messageId>?e=<unix s>&s=<mac>  one file of a visitor's chat
//   (v1.2-w3), by the signed, short-lived link GET messages hands out (src/lib/webchat/media-url.ts).
//   No token in the URL: the link is bound to the widget and the message, and expires in 15 to 30
//   minutes. The signature is checked before anything is read. Then the message must be an image or
//   document of a web chat of this widget, from the visitor or a team message that went out, whose
//   media is this workspace's chat-media. left-e: while flows run on website chat, a bot message may also
//   point at this workspace's flow-media (a flow step's own file). Served with the stored type (one of five), nosniff, a
//   sandbox CSP, images inline and PDFs as a download. Every refusal is the same 404; nothing is
//   logged but an error's name. Off: 404 first thing.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getMedia } from '@/lib/storage/server';
import { WEBCHAT_FILE_TYPES } from '@/lib/webchat/capabilities';
import { webchatFlowsEnabled } from '@/lib/webchat/config';
import { limitMedia } from '@/lib/webchat/limits';
import { verifyWebchatMedia } from '@/lib/webchat/media-url';
import { widgetGate } from '@/lib/webchat/public-config';
import { guard, notFound, tooMany } from '../../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string; messageId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = '/api/media/object?';

/** The bucket and key of a stored message media URL (mediaObjectUrl form) a visitor may read, under this workspace, else null. */
function visitorMedia(mediaUrl: string | null, senderType: string, accountId: string): { bucket: string; key: string } | null {
  if (!mediaUrl?.startsWith(PREFIX)) return null;
  const query = new URLSearchParams(mediaUrl.slice(PREFIX.length));
  const key = query.get('key');
  const bucket = query.get('bucket');
  if (bucket !== 'chat-media' && !(bucket === 'flow-media' && senderType === 'bot' && webchatFlowsEnabled())) return null;
  if (!key || !key.startsWith(`account-${accountId.toLowerCase()}/`)) return null;
  return { bucket, key };
}

export async function GET(request: Request, { params }: Params) {
  const { key, messageId } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    const limited = limitMedia(request, key);
    if (limited) return tooMany(limited);
    const gate = await widgetGate(key);
    if (!gate || !UUID.test(messageId)) return notFound();
    const search = new URL(request.url).searchParams;
    if (!verifyWebchatMedia(gate.widgetId, messageId, search.get('e'), search.get('s'))) return notFound();
    const [row] = await withTenant({ accountId: gate.accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ media_url: string | null; content_type: string; sender_type: string }[]>`
      SELECT m.media_url, m.content_type, m.sender_type FROM messages m
        JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE m.account_id=${gate.accountId}::uuid AND m.id=${messageId}::uuid
        AND c.channel='webchat' AND c.web_widget_id=${gate.widgetId}::uuid
        AND m.content_type IN ('image','document')
        AND (m.sender_type='customer' OR (m.sender_type IN ('agent','bot') AND m.status IN ('sent','delivered','read')))`,
    getWorkerPrisma());
    const media = row ? visitorMedia(row.media_url, row.sender_type, gate.accountId) : null;
    if (!media) return notFound();
    const { object, contentType } = await getMedia({ accountId: gate.accountId, role: 'owner' }, media.bucket, media.key);
    const mime = contentType.toLowerCase().split(';')[0].trim();
    if (!object.Body || !(WEBCHAT_FILE_TYPES as readonly string[]).includes(mime)) return notFound();
    const image = mime.startsWith('image/');
    return new Response(object.Body.transformToWebStream() as ReadableStream<Uint8Array>, {
      headers: {
        'Content-Type': mime,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': image ? 'inline' : 'attachment; filename="file.pdf"',
        'Cache-Control': 'private, max-age=600',
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch (error) {
    // Unknown object, storage errors and the rest: the same 404. The error's name only.
    console.error('[webchat] media failed', error instanceof Error ? error.name : 'unknown');
    return notFound();
  }
}

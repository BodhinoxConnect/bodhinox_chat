// GET /api/public/webchat/<key>/asset/<mediaId>  a widget's launcher or header picture (v1.2-w6).
//   Anonymous like the config route; the loader shows it on the customer's site, so it may be loaded
//   cross-origin. Only the appearance's ids and the AI avatar (v1.5-j: set on the gate only while WEBCHAT_AI_ENABLED
//   and the widget's AI replies are on) are served, so the route cannot
//   be used to walk the media library, and the bytes are read inside the widget's workspace (an id of
//   another workspace is the same 404). Images only, nosniff, sandbox CSP. Off: 404 first thing.
import { streamShopMedia } from '@/app/api/public/store/_lib/media';
import { mediaIdsOf } from '@/lib/webchat/appearance';
import { limitMedia } from '@/lib/webchat/limits';
import { widgetGate } from '@/lib/webchat/public-config';
import { guard, notFound, tooMany } from '../../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string; mediaId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { key, mediaId } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    const limited = limitMedia(request, key);
    if (limited) return tooMany(limited);
    const gate = await widgetGate(key);
    const id = mediaId.toLowerCase();
    // The appearance holds only well-formed ids, so membership also checks the format.
    if (!gate || !(mediaIdsOf(gate.appearance).includes(id) || id === gate.aiAvatar)) return notFound();
    const image = await streamShopMedia(gate.accountId, null, id);
    if (image.status !== 200) return notFound();
    const headers = new Headers(image.headers);
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    headers.set('Cache-Control', 'public, max-age=86400');
    return new Response(image.body, { status: 200, headers });
  } catch (error) {
    // Unknown object, storage errors and the rest: the same 404. The error's name only.
    console.error('[webchat] asset failed', error instanceof Error ? error.name : 'unknown');
    return notFound();
  }
}

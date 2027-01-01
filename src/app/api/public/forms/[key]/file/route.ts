// GET /api/public/forms/<key>/file?t=<signed link>  the file a live web form offers to a visitor who sent it (backlog 189, WEB_FORMS_ENABLED).
//   The link is made only by the finish answer (step/route.ts) and names the form, the file and its end (ref.ts). The form must still be
//   live and still offer exactly that file, and the file must still be in the workspace's media library. 200 is always an attachment;
//   410 an expired link and 404 everything else, as a short page: a browser opens this address itself.
import { webFormsEnabled, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { offeredFile } from '@/lib/web-forms/after-file';
import { inPublicFormTenant, loadLiveForm, resolveLiveForm } from '@/lib/web-forms/drafts';
import { formBurstAllowed } from '@/lib/web-forms/limits';
import { verifyFormFile } from '@/lib/web-forms/ref';
import { getT } from '@/lib/i18n/translate';
import { attachmentDisposition } from '@/lib/media/disposition';
import { baseMimeType, MEDIA_PROXY_CSP } from '@/lib/media/proxy-response-headers';
import { getMedia } from '@/lib/storage/server';
import { burstAllowed, notFound, NO_STORE, publicError } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Why there is no file, in words (never which of the checks failed, but that the link is old). */
function notice(status: number): Response {
  const key = status === 410 ? 'fileExpired' : status === 429 ? 'errors.too_many_requests' : status === 404 ? 'fileGone' : 'errors.generic';
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${esc(getT('WebForms.public')('metaTitle'))}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem"><p>${esc(getT('WebForms.public')(key))}</p></body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });
}

export async function GET(request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    if (!(await burstAllowed('file', request, WEB_FORM_LIMITS.page))) return notice(429);
    const ref = await resolveLiveForm((await params).key);
    if (!ref) return notice(404);
    const link = verifyFormFile(new URL(request.url).searchParams.get('t'), ref.formId);
    if (!link) return notice(404);
    if (link === 'expired') return notice(410);
    if (!(await formBurstAllowed('file', ref.formId))) return notice(429);
    const file = await inPublicFormTenant(ref.accountId, async (tx) => {
      const form = await loadLiveForm(tx, ref);
      return form?.afterMediaId === link.mediaId ? offeredFile(tx, ref.accountId, link.mediaId) : null;
    });
    if (!file) return notice(404);
    const headers = {
      'Content-Type': baseMimeType(file.contentType) || 'application/octet-stream', 'Content-Disposition': attachmentDisposition(file.filename),
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': MEDIA_PROXY_CSP, ...NO_STORE,
    };
    // Next.js answers HEAD with this handler and never reads the body, so the file is not opened.
    if (request.method === 'HEAD') return new Response(null, { headers });
    const { object } = await getMedia({ accountId: ref.accountId, role: 'owner' }, file.bucket, file.objectKey);
    if (!object.Body) return notice(404);
    return new Response(object.Body.transformToWebStream() as ReadableStream<Uint8Array>, { headers });
  } catch (error) {
    return notice(publicError(error, 'file').status);
  }
}

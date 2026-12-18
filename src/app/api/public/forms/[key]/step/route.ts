// POST /api/public/forms/<key>/step  { token? | ref?, screen, answers, finish?, website? }  (v2.4-f, WEB_FORMS_ENABLED)
//   Saves one screen's answers to the visitor's draft. 200 { step, finished }; 400 { code: 'invalid', errors: [{ field, code }] };
//   409 finished; 410 draft_gone; 413 too_large; 429 too_many. Finishing a draft opened from a personal link fills the
//   contact fields the form maps answers to; an anonymous draft never touches a contact.
import { assertOrigin } from '@/lib/auth/csrf';
import { webFormsEnabled, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { applyFinishedSaveTo, inPublicFormTenant, loadLiveForm, resolveLiveForm, saveStep } from '@/lib/web-forms/drafts';
import { burstAllowed, isBot, json, notFound, publicError, readBody, tooLarge, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function POST(request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    assertOrigin(request);
    if (!(await burstAllowed('step', request, WEB_FORM_LIMITS.step))) return tooMany();
    const body = await readBody(request);
    if (body === 'too_large') return tooLarge();
    if (!body || (body.token !== undefined && typeof body.token !== 'string') || (body.ref !== undefined && typeof body.ref !== 'string')
      || typeof body.screen !== 'number' || (body.finish !== undefined && typeof body.finish !== 'boolean')
      || !body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) {
      return json({ code: 'invalid' }, 400);
    }
    const finish = body.finish === true;
    if (isBot(body)) return json({ step: body.screen + 1, finished: finish });
    const ref = await resolveLiveForm((await params).key);
    if (!ref) return notFound();
    const saved = await inPublicFormTenant(ref.accountId, async (tx) => {
      const form = await loadLiveForm(tx, ref);
      if (!form) return null;
      return saveStep(tx, form, { token: body.token, ref: body.ref }, body.screen, body.answers, finish);
    });
    if (!saved) return notFound();
    if (saved.saveTo) await applyFinishedSaveTo(ref.accountId, saved.saveTo);
    return json({ step: saved.step, finished: saved.finished });
  } catch (error) {
    return publicError(error, 'step');
  }
}

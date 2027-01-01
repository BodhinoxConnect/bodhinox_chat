// POST /api/public/forms/<key>/step  { token? | ref?, screen, answers, finish?, website? }  (v2.4-f, WEB_FORMS_ENABLED)
//   Saves one screen's answers to the visitor's draft. 200 { step, finished, after? } (`after`: the address or file the form gives
//   once it is sent, backlog 189; nothing else tells a visitor of it); 400 { code: 'invalid', errors: [{ field, code }] };
//   409 finished; 410 draft_gone; 413 too_large; 429 too_many (per IP or per form). Finishing a draft opened from a personal link queues a
//   job (same transaction) that fills the contact's empty fields the form maps answers to (never one with a value; this answer does not say which); an anonymous draft never touches a contact.
import { assertOrigin } from '@/lib/auth/csrf';
import { webFormsEnabled, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { inPublicFormTenant, loadLiveForm, resolveLiveForm, saveStep } from '@/lib/web-forms/drafts';
import { formBurstAllowed } from '@/lib/web-forms/limits';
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
    if (!(await formBurstAllowed('write', ref.formId))) return tooMany();
    const saved = await inPublicFormTenant(ref.accountId, async (tx) => {
      const form = await loadLiveForm(tx, ref);
      if (!form) return null;
      return saveStep(tx, form, { token: body.token, ref: body.ref }, body.screen, body.answers, finish);
    });
    if (!saved) return notFound();
    return json({ step: saved.step, finished: saved.finished, ...(saved.after && { after: saved.after }) });
  } catch (error) {
    return publicError(error, 'step');
  }
}

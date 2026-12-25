// POST /api/public/forms/<key>/draft  { token? | ref?, website? }  (v2.4-f, WEB_FORMS_ENABLED)
//   Opens or resumes the visitor's draft. 200 { linked, step, answers } for an existing one; 201 { token?, linked, step,
//   answers } for a new one (the token only for an anonymous draft, returned once). linked=false means the ref sent (if
//   any) was not accepted and the page must use the token from now on. 410 draft_gone when a token's draft is
//   gone, finished or expired (the page starts again). A new anonymous draft counts against a durable per-IP limit
//   and the form's daily cap (429); every call counts against the per-IP and per-form burst limits (429). A filled honeypot gets a success-shaped answer and nothing is written.
import { assertOrigin } from '@/lib/auth/csrf';
import { enforceAuthRateLimit } from '@/lib/auth/service';
import { webFormsEnabled, WEB_FORM_DRAFT_OPEN_LIMIT, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { inPublicFormTenant, loadLiveForm, openDraft, resolveLiveForm } from '@/lib/web-forms/drafts';
import { formBurstAllowed } from '@/lib/web-forms/limits';
import { burstAllowed, clientIp, isBot, json, notFound, publicError, readBody, tooLarge, tooMany } from '../../_lib/public';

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
    if (!body || (body.token !== undefined && typeof body.token !== 'string') || (body.ref !== undefined && typeof body.ref !== 'string')) {
      return json({ code: 'invalid' }, 400);
    }
    if (isBot(body)) return json({ linked: false, step: 0, answers: {} }, 201);
    const ref = await resolveLiveForm((await params).key);
    if (!ref) return notFound();
    if (!(await formBurstAllowed('write', ref.formId))) return tooMany();
    const { action, maximum, windowSeconds } = WEB_FORM_DRAFT_OPEN_LIMIT;
    const opened = await inPublicFormTenant(ref.accountId, async (tx) => {
      const form = await loadLiveForm(tx, ref);
      if (!form) return 'not_found' as const;
      return openDraft(tx, form, { token: body.token, ref: body.ref },
        { beforeAnonymous: () => enforceAuthRateLimit(action, clientIp(request), maximum, windowSeconds) });
    });
    if (opened === 'not_found') return notFound();
    if (!opened) return json({ code: 'draft_gone' }, 410);
    const { token, linked, step, answers, created } = opened;
    return json(token ? { token, linked, step, answers } : { linked, step, answers }, created ? 201 : 200);
  } catch (error) {
    return publicError(error, 'draft');
  }
}

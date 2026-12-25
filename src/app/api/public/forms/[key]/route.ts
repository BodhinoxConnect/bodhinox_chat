// GET /api/public/forms/<key>  a live web form for its public page (v2.4-f, WEB_FORMS_ENABLED).
//   200 { name, definition, success_message } (the definition without save_to); 429 over the per-IP or per-form
//   burst limit; 404 for anything else.
import { webFormsEnabled, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { publicDefinition } from '@/lib/web-forms/answers';
import { inPublicFormTenant, loadLiveForm, resolveLiveForm } from '@/lib/web-forms/drafts';
import { formBurstAllowed } from '@/lib/web-forms/limits';
import { burstAllowed, json, notFound, publicError, tooMany } from '../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function GET(request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    if (!(await burstAllowed('page', request, WEB_FORM_LIMITS.page))) return tooMany();
    const ref = await resolveLiveForm((await params).key);
    if (!ref) return notFound();
    if (!(await formBurstAllowed('read', ref.formId))) return tooMany();
    const form = await inPublicFormTenant(ref.accountId, (tx) => loadLiveForm(tx, ref));
    if (!form) return notFound();
    return json({ name: form.name, definition: publicDefinition(form.definition), success_message: form.definition.success_message ?? null });
  } catch (error) {
    return publicError(error, 'page');
  }
}

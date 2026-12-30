import { NextResponse } from 'next/server';
import { createClient } from '@/lib/data/server';
import { toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';
import { LIBRARY_WORDINGS, libraryIndustryLabel, listLibraryTemplates } from '@/lib/whatsapp/template-library';
import { templateLanguageForAppLocale } from '@/lib/whatsapp/template-languages';
import { templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';

const t = getT('Api');

/**
 * GET /api/whatsapp/templates/library
 *
 * Returns the premade template library (src/lib/whatsapp/template-library.ts)
 * with full payload fields — it is static, code-shipped content with no
 * account data — plus the language code that matches this build's locale
 * so the editor can prefill it. Copying an entry only fills the editor;
 * saving and submitting go through the existing template routes.
 *
 * `?wording=hi` answers the messages in Hindi (language 'hi') while
 * TEMPLATE_ORGANISE_ENABLED is on (v3.1-d); `wordings` then lists the choices.
 *
 * Available to any signed-in user.
 */
export async function GET(request: Request) {
  const db = await createClient().catch(toErrorResponse);
  if (db instanceof Response) return db;
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { error: t('common.unauthorized') },
      { status: 401 }
    );
  }
  const organise = templateOrganiseEnabled();
  const wording = organise && new URL(request.url).searchParams.get('wording') === 'hi' ? 'hi' : 'default';
  const templates = listLibraryTemplates(wording).map((tpl) => ({
    ...tpl,
    industry_label: libraryIndustryLabel(tpl.industry),
  }));
  return NextResponse.json({
    language: wording === 'hi' ? 'hi' : templateLanguageForAppLocale(),
    templates,
    ...(organise ? { wordings: LIBRARY_WORDINGS } : {}),
  });
}

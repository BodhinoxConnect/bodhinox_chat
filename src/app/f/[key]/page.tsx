// /f/<key>: a live web form for anyone with the link (v2.4-f, WEB_FORMS_ENABLED). Outside the (auth) and
// (dashboard) groups; noindex and no-referrer (a personal link carries a signed ref in its query).
// Not found while the switch is off, and for an unknown, draft or closed form. Over the per-address limit (checked
// before any lookup) or the per-form one it shows a short notice: a page cannot answer 429, the form APIs do.
// The per-address limit needs RATE_LIMIT_REAL_IP_ENABLED: until then the key is a whole Railway edge, and 60 views a
// minute shared by every visitor behind it would turn real people away.
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { PublicWebForm } from '@/components/web-forms/public-web-form';
import { requestIpKey } from '@/lib/auth/request-ip';
import { checkRateLimit } from '@/lib/rate-limit';
import { PUBLIC_KEY, webFormsEnabled, WEB_FORM_LIMITS } from '@/lib/web-forms/config';
import { resolveLiveForm } from '@/lib/web-forms/drafts';
import { formBurstAllowed } from '@/lib/web-forms/limits';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('WebForms.public');
  return { title: t('metaTitle'), referrer: 'no-referrer', robots: { index: false, follow: false } };
}

/** The caller's rate-limit key from this request's address headers. */
async function viewerIp(): Promise<string> {
  const incoming = await headers();
  const address = new Headers();
  for (const name of ['x-real-ip', 'x-forwarded-for']) {
    const value = incoming.get(name);
    if (value) address.set(name, value);
  }
  return requestIpKey(address);
}

async function TooManyNotice() {
  const t = await getTranslations('WebForms.public.errors');
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <p role="alert" className="text-center text-sm text-muted-foreground">{t('too_many_requests')}</p>
    </div>
  );
}

export default async function WebFormPage({ params }: { params: Promise<{ key: string }> }) {
  if (!webFormsEnabled()) notFound();
  const { key } = await params;
  if (!PUBLIC_KEY.test(key)) notFound();
  const perAddress = process.env.RATE_LIMIT_REAL_IP_ENABLED === 'true';
  if (perAddress && !(await checkRateLimit(`webforms:view:${await viewerIp()}`, WEB_FORM_LIMITS.view)).success) return TooManyNotice();
  const form = await resolveLiveForm(key);
  if (!form) notFound();
  if (!(await formBurstAllowed('read', form.formId))) return TooManyNotice();
  return (
    <div className="flex min-h-screen justify-center bg-background px-4 pt-6 pb-10 sm:items-start sm:py-12">
      <PublicWebForm formKey={key} />
    </div>
  );
}

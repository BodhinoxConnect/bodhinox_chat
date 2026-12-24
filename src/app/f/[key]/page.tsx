// /f/<key>: a live web form for anyone with the link (v2.4-f, WEB_FORMS_ENABLED). Outside the (auth) and
// (dashboard) groups; noindex and no-referrer (a personal link carries a signed ref in its query).
// Not found while the switch is off, and for an unknown, draft or closed form.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { PublicWebForm } from '@/components/web-forms/public-web-form';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { resolveLiveForm } from '@/lib/web-forms/drafts';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('WebForms.public');
  return { title: t('metaTitle'), referrer: 'no-referrer', robots: { index: false, follow: false } };
}

export default async function WebFormPage({ params }: { params: Promise<{ key: string }> }) {
  if (!webFormsEnabled()) notFound();
  const { key } = await params;
  if (!(await resolveLiveForm(key))) notFound();
  return (
    <div className="flex min-h-screen justify-center bg-background px-4 pt-6 pb-10 sm:items-start sm:py-12">
      <PublicWebForm formKey={key} />
    </div>
  );
}

// /contact: the address for privacy, data deletion and support questions
// (SUPPORT_EMAIL, defaulting to the published address) and the business details.
// Rendered per request so the address can change without a build.

import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { BUSINESS, supportEmail } from '../contact-email';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing.legal');
  return { title: t('contactTitle') };
}

export default async function ContactPage() {
  const t = await getTranslations('Marketing.legal');
  const email = supportEmail();
  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-12 text-[15px]">
      <h2 className="text-2xl font-semibold tracking-tight">{t('contactTitle')}</h2>
      <p className="text-sm text-muted-foreground"><em>{t('lastUpdated')}</em></p>
      <p>
        {t('contactEmail')}{' '}
        <a data-testid="support-email" href={`mailto:${email}`} className="text-primary underline underline-offset-2">
          {email}
        </a>
      </p>
      <p className="text-muted-foreground">{t('contactResponse')}</p>
      <h3 className="pt-4 text-lg font-semibold">{t('businessTitle')}</h3>
      <p data-testid="business-details">
        {t('businessOperator')}
        <br />
        {t('businessUdyam', { number: BUSINESS.udyam })}
        <br />
        {t('businessAddress', { address: BUSINESS.address })}
        <br />
        {t('businessPhone')}{' '}
        <a href={`tel:${BUSINESS.phone.replace(/\s/g, '')}`} className="text-primary underline underline-offset-2">{BUSINESS.phone}</a>
        <br />
        {t('businessEmail')}{' '}
        <a href={`mailto:${BUSINESS.email}`} className="text-primary underline underline-offset-2">{BUSINESS.email}</a>
      </p>
    </div>
  );
}

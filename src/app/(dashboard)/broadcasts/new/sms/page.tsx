import { Suspense } from 'react';
import { notFound } from 'next/navigation';

import { SmsWizard } from '@/components/broadcasts/sms/sms-wizard';
import { smsCampaignsUiEnabled } from '@/lib/sms/config';

/** v2.3-b: a new SMS campaign. There is no such page while the switch is off. */
export default function NewSmsCampaignPage() {
  if (!smsCampaignsUiEnabled()) notFound();
  // useSearchParams needs a Suspense boundary, or the production build cannot prerender the page.
  return <Suspense fallback={null}><SmsWizard /></Suspense>;
}

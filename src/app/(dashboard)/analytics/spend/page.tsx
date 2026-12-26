import { notFound } from 'next/navigation';

import { SpendTab } from '@/components/analytics/insights/spend-tab';
import { whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Spend (backlog 321): not found while WHATSAPP_SPEND_REPORT_ENABLED is off. */
export default function AnalyticsSpendPage() {
  if (!whatsappSpendReportEnabled()) notFound();
  return <SpendTab />;
}

import { notFound } from 'next/navigation';

import { FailuresTab } from '@/components/analytics/insights/failures-tab';
import { failureReportEnabled } from '@/lib/analytics/failures-config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Failed messages (v1.1-g): not found while FAILURE_REPORT_ENABLED is off. */
export default function AnalyticsFailuresPage() {
  if (!failureReportEnabled()) notFound();
  return <FailuresTab />;
}

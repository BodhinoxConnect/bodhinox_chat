import { notFound } from 'next/navigation';

import { MessageLogTab } from '@/components/analytics/insights/message-log-tab';
import { messageLogEnabled } from '@/lib/reports/message-log-config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Message log (v1.3-n): not found while MESSAGE_LOG_ENABLED is off. */
export default function AnalyticsMessageLogPage() {
  if (!messageLogEnabled()) notFound();
  return <MessageLogTab />;
}

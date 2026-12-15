import { notFound } from 'next/navigation';

import { CallsTab } from '@/components/analytics/insights/calls-tab';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Calls (v2.0-f): not found while WHATSAPP_CALLING_ENABLED is off. */
export default function AnalyticsCallsPage() {
  if (!callingEnabled()) notFound();
  return <CallsTab />;
}

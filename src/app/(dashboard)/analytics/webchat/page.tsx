import { notFound } from 'next/navigation';

import { WebchatTab } from '@/components/analytics/webchat/webchat-tab';
import { webchatEnabled } from '@/lib/webchat/config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Website chat (v1.2-w8): not found while WEBCHAT_ENABLED is off. */
export default function AnalyticsWebchatPage() {
  if (!webchatEnabled()) notFound();
  return <WebchatTab />;
}

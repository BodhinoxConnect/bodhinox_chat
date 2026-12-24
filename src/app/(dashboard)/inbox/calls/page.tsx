import { notFound } from 'next/navigation';

import { CallHistory } from '@/components/calls/call-history/call-history';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Call history (v2.0-d), opened from the phone icon above the conversation list: not found while WHATSAPP_CALLING_ENABLED is off. */
export default function CallHistoryPage() {
  if (!callingEnabled()) notFound();
  return <CallHistory />;
}

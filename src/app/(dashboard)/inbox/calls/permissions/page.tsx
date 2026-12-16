import { notFound } from 'next/navigation';

import { CallPermissionsList } from '@/components/calls/call-permissions-list';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Call permissions (v2.0-c), opened from the call history: not found while WHATSAPP_CALLING_OUTBOUND_ENABLED is off. */
export default function CallPermissionsPage() {
  if (!callingOutboundEnabled()) notFound();
  return <CallPermissionsList />;
}

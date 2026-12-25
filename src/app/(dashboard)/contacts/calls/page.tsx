import { notFound } from 'next/navigation';

import { CallHistory } from '@/components/calls/call-history/call-history';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Contacts > Call history: the page of /inbox/calls inside the Contacts frame. Not found while calling is off. */
export default function ContactsCallHistoryPage() {
  if (!callingEnabled()) notFound();
  return <CallHistory whatsapp inContacts />;
}

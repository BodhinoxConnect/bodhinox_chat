import { notFound } from 'next/navigation';
import { Suspense } from 'react';

import { TicketsPage } from '@/components/customer-tickets/tickets-page';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';

// The switch is read per request, so this page is never prerendered with the build's value.
export const dynamic = 'force-dynamic';

/** Sales › Tickets (v2.2-e): customer tickets the member can see, with filters and saved views. */
export default function Page() {
  if (!customerTicketsEnabled()) notFound();
  return (
    <Suspense fallback={null}>
      <TicketsPage />
    </Suspense>
  );
}

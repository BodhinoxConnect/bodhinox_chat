import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { ContactProfile } from '@/components/contacts/contact-profile';
import { contactShopStatsEnabled } from '@/lib/contacts/shop-stats-config';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// /contacts/[id]: one contact's full-page profile. The contact and every section load through
// the tenant-scoped data client and /api/contacts/[id], so another workspace's id shows "not found".
export default async function ContactPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  return (
    <Suspense fallback={null}>
      <div data-contact-page className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <ContactProfile key={id} contactId={id} shopStats={contactShopStatsEnabled()} />
      </div>
    </Suspense>
  );
}

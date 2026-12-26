import type { ReactNode } from 'react';
import { ContactsShell } from '@/components/contacts/contacts-shell';
import { contactShopStatsEnabled } from '@/lib/contacts/shop-stats-config';

// The shop figures' switch is read when the page is served, not when the app is built.
export const dynamic = 'force-dynamic';

// Every Contacts page sits in one frame: the left list of views (lg and up), then the page.
export default function ContactsLayout({ children }: { children: ReactNode }) {
  return <ContactsShell shopStats={contactShopStatsEnabled()}>{children}</ContactsShell>;
}

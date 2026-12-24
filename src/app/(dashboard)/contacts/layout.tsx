import type { ReactNode } from 'react';
import { ContactsShell } from '@/components/contacts/contacts-shell';

// Every Contacts page sits in one frame: the left list of views (lg and up), then the page.
export default function ContactsLayout({ children }: { children: ReactNode }) {
  return <ContactsShell>{children}</ContactsShell>;
}

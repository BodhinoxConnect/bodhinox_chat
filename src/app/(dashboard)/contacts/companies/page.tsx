'use client';

// P4 UI preview (System B): Contacts › Companies, company records linking several contacts.
import { ContactsHeader } from '@/components/contacts/contacts-header';
import { CompaniesView } from '@/components/pipelines/preview/sales-preview';

export default function ContactCompaniesPage() {
  return (
    <div className="min-w-0 space-y-5">
      <ContactsHeader />
      <CompaniesView />
    </div>
  );
}

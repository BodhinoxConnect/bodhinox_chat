'use client';

// P4 UI preview (System B): Contacts › Companies, company records linking several contacts.
import { useTranslations } from 'next-intl';
import { ContactsPage } from '@/components/contacts/contacts-header';
import { CompaniesView, NewCompanyButton } from '@/components/pipelines/preview/sales-preview';

export default function ContactCompaniesPage() {
  const tc = useTranslations('P4Preview.sales.companies');
  return (
    <ContactsPage title={tc('menu')} primaryAction={<NewCompanyButton />}>
      <CompaniesView />
    </ContactsPage>
  );
}

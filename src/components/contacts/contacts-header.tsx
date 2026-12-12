'use client';

// The Contacts page header shared by its three tabs (People, Segments, Custom
// fields): the shared PageHeader with the tab's one primary action and a "more"
// menu for the rest. The tabs themselves render in the shared section tab bar
// (src/components/layout/sections.ts), like every other section.
// P4 UI preview: the "more" menu also opens Companies (/contacts/companies, sample data).
import type { ReactNode } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader, type PageHeaderAction } from '@/components/ui/page-header';

export function ContactsHeader({ primaryAction, moreActions }: { primaryAction?: ReactNode; moreActions?: PageHeaderAction[] }) {
  const t = useTranslations('Contacts.redesign');
  const tp = useTranslations('P4Preview.sales.companies');
  const actions: PageHeaderAction[] = [...(moreActions ?? []), { label: tp('menu'), icon: Building2, href: '/contacts/companies' }];
  return <PageHeader title={t('title')} subtitle={t('subtitle')} primaryAction={primaryAction} moreActions={actions} className="mb-0" />;
}

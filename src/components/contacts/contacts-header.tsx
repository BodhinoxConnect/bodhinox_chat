'use client';

// The Contacts page header shared by its three tabs (People, Segments, Custom
// fields): the shared PageHeader with the tab's one primary action and a "more"
// menu for the rest. The tabs themselves render in the shared section tab bar
// (src/components/layout/sections.ts), like every other section.
// P4 UI preview: the "more" menu also opens Companies (/contacts/companies, sample data).
import type { ReactNode } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { MoreMenu, PageHeader, type PageHeaderAction } from '@/components/ui/page-header';

/** `compact`: only the actions (the ... menu and the main button), for the people toolbar, which has no page title. */
export function ContactsHeader({ primaryAction, moreActions, compact = false }: { primaryAction?: ReactNode; moreActions?: PageHeaderAction[]; compact?: boolean }) {
  const t = useTranslations('Contacts.redesign');
  const tp = useTranslations('P4Preview.sales.companies');
  const actions: PageHeaderAction[] = [...(moreActions ?? []), { label: tp('menu'), icon: Building2, href: '/contacts/companies' }];
  if (compact) {
    return (
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <MoreMenu actions={actions} />
        {primaryAction}
      </div>
    );
  }
  return <PageHeader title={t('title')} subtitle={t('subtitle')} primaryAction={primaryAction} moreActions={actions} className="mb-0" />;
}

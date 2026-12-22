'use client';

// The Contacts page header shared by its three tabs (People, Segments, Custom
// fields): the shared PageHeader with the tab's one primary action and a "more"
// menu for the rest. The tabs themselves render in the shared section tab bar
// (src/components/layout/sections.ts), like every other section.
// P4 UI preview: the "more" menu also opens Companies (/contacts/companies, sample data).
import type { ReactNode } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { MoreMenu, type PageHeaderAction } from '@/components/ui/page-header';

/** The actions of the people toolbar: the ... menu and the main button. */
export function ContactsHeader({ primaryAction, moreActions }: { primaryAction?: ReactNode; moreActions?: PageHeaderAction[] }) {
  const tp = useTranslations('P4Preview.sales.companies');
  const actions: PageHeaderAction[] = [...(moreActions ?? []), { label: tp('menu'), icon: Building2, href: '/contacts/companies', preview: true }];
  return (
    <div className="ms-auto flex shrink-0 items-center gap-2">
      <MoreMenu actions={actions} />
      {primaryAction}
    </div>
  );
}

/**
 * A Contacts sub-page: its name and its one main button on one line, in the same column as the body below,
 * which scrolls on its own. Below lg the top bar already shows the name and the left list is not there, so
 * the line holds the ... menu and the button.
 */
export function ContactsPage({ title, primaryAction, children }: { title: string; primaryAction?: ReactNode; children: ReactNode }) {
  const tp = useTranslations('P4Preview.sales.companies');
  return (
    <>
      <div data-tuck="" className="shrink-0 px-4 pt-3 lg:px-6 lg:pt-6">
        <div className="mx-auto flex min-h-9 max-w-4xl items-center gap-3">
          <h1 className="text-large-title text-foreground min-w-0 flex-1 truncate ps-4 max-lg:sr-only">{title}</h1>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <div className="lg:hidden">
              <MoreMenu actions={[{ label: tp('menu'), icon: Building2, href: '/contacts/companies', preview: true }]} />
            </div>
            {primaryAction}
          </div>
        </div>
      </div>
      <div data-contact-page className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto p-4 lg:px-6">
        <div className="mx-auto min-w-0 max-w-4xl space-y-6">{children}</div>
      </div>
    </>
  );
}

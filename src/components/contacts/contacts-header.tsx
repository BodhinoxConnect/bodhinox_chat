'use client';

// The Contacts page header shared by its three tabs (People, Segments, Custom
// fields): the shared PageHeader with the tab's one primary action and a "more"
// menu for the rest. The tabs themselves render in the shared section tab bar
// (src/components/layout/sections.ts), like every other section.
// P4 UI preview: the "more" menu also opens Companies (/contacts/companies, sample data).
import type { ReactNode } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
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
 * The bar above a Contacts sub-page, laid out like the Inbox toolbar: a short hint on the left, the page's
 * one main button (and, below lg, the ... menu) on the right. With no main button the bar only shows below
 * lg, where the left list is not there. The page name stays in the top bar; an h1 is kept for screen readers.
 */
export function ContactsPageBar({ title, hint, primaryAction, moreActions }: { title: string; hint?: ReactNode; primaryAction?: ReactNode; moreActions?: PageHeaderAction[] }) {
  const tp = useTranslations('P4Preview.sales.companies');
  const actions: PageHeaderAction[] = [...(moreActions ?? []), { label: tp('menu'), icon: Building2, href: '/contacts/companies', preview: true }];
  return (
    <>
      <h1 className="sr-only">{title}</h1>
      <div data-tuck="" className={cn('border-border flex shrink-0 items-center gap-3 border-b px-4 py-2.5', !primaryAction && 'lg:hidden')}>
        {hint ? <p className="text-muted-foreground min-w-0 flex-1 text-[13px] leading-snug">{hint}</p> : null}
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <div className="lg:hidden">
            <MoreMenu actions={actions} />
          </div>
          {primaryAction}
        </div>
      </div>
    </>
  );
}

/** A Contacts sub-page: the bar, then the page body in its own scrolling, padded area. */
export function ContactsPage({ title, hint, primaryAction, children }: { title: string; hint?: ReactNode; primaryAction?: ReactNode; children: ReactNode }) {
  return (
    <>
      <ContactsPageBar title={title} hint={hint} primaryAction={primaryAction} />
      <div data-contact-page className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto min-w-0 max-w-4xl space-y-6">{children}</div>
      </div>
    </>
  );
}

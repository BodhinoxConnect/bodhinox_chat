'use client';

// The Contacts frame, laid out like the Inbox: a quiet left list of the contact views (All contacts,
// Segments, Lists, Tags, Custom fields, Companies), then the page. All contacts is itself list + detail
// (see app/(dashboard)/contacts/page.tsx); the other pages scroll in their own padded area.
// From lg the list is here and the header's tab row is hidden (section-tabs.tsx); below lg the tabs stay.
import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Building2, Hash, Layers, ListChecks, SlidersHorizontal, UsersRound, UserRound } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useCan } from '@/hooks/use-can';
import { PreviewPill } from '@/components/preview/preview-kit';

const ROW = 'flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-start text-[13px] transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';

export function ContactsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const ts = useTranslations('Sidebar');
  const tc = useTranslations('P4Preview.sales.companies');
  const td = useTranslations('Contacts.duplicates');
  const canEditSettings = useCan('edit-settings');
  const people = pathname === '/contacts';

  const items = [
    { href: '/contacts', label: ts('people'), icon: UserRound, match: (p: string) => p === '/contacts' || /^\/contacts\/[0-9a-f-]{20,}/.test(p) },
    { href: '/contacts/segments', label: ts('segments'), icon: Layers },
    { href: '/contacts/lists', label: ts('lists'), icon: ListChecks },
    { href: '/contacts/tags', label: ts('tags'), icon: Hash },
    { href: '/contacts/fields', label: ts('customFields'), icon: SlidersHorizontal },
  ];
  const more = [
    { href: '/contacts/companies', label: tc('menu'), icon: Building2, preview: true },
    ...(canEditSettings ? [{ href: '/contacts/duplicates', label: td('findDuplicates'), icon: UsersRound }] : []),
  ];
  const row = (item: { href: string; label: string; icon: typeof UserRound; match?: (p: string) => boolean; preview?: boolean }) => {
    const active = item.match ? item.match(pathname) : pathname === item.href || pathname.startsWith(`${item.href}/`);
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          aria-current={active ? 'page' : undefined}
          className={cn(ROW, item.preview && 'gap-1.5', active ? 'bg-muted text-foreground font-semibold' : 'text-foreground/85 hover:bg-muted/60')}
        >
          <item.icon className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <span className="truncate">{item.label}</span>
          {item.preview && <PreviewPill className="ms-auto px-1.5" />}
        </Link>
      </li>
    );
  };

  return (
    <div className="studio-fill bg-card flex min-h-0 min-w-0 flex-1" data-testid="contacts-shell">
      <nav aria-label={ts('contacts')} data-contacts-rail className="border-border bg-card hidden h-full w-[200px] shrink-0 flex-col border-r lg:flex">
        <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <ul className="space-y-px">{items.map(row)}</ul>
          <ul className="bg-muted/50 mt-3 space-y-px rounded-xl p-1">{more.map(row)}</ul>
        </div>
      </nav>
      {people ? (
        <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      )}
    </div>
  );
}

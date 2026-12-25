'use client';

// The console's chrome, in the app's own sidebar language (studio-shell): a grouped sidebar on
// desktop (>= 1024px) beside the content sheet, and below that a top bar whose menu button opens
// the same navigation in a sheet. The server layout decides which items the role may see.

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity, ArrowLeft, Globe, Ticket, Building2, CircleDollarSign, Layers, LayoutDashboard, LifeBuoy, Megaphone, Menu, MessageCircle, MonitorPlay, PhoneCall, RadioTower, ReceiptText, ScrollText,
  Sparkles, Tags, Users,
  type LucideIcon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import type { PlatformRole } from '@/lib/platform/permissions';
import { Initials } from './console-ui';

export type ConsoleNavKey = 'overview' | 'tenants' | 'tickets' | 'support' | 'plans' | 'billing' | 'health' | 'audit' | 'team' | 'announcements' | 'ai' | 'aiUsage' | 'aiPrices'
  | 'demo' | 'whatsapp' | 'voice' | 'shopDomains' | 'status';

export const CONSOLE_NAV: { group: 'top' | 'customers' | 'revenue' | 'operations' | 'administration'; items: { key: ConsoleNavKey; href: string }[] }[] = [
  { group: 'top', items: [{ key: 'overview', href: '/platform' }] },
  { group: 'customers', items: [{ key: 'tenants', href: '/platform/tenants' }, { key: 'tickets', href: '/platform/tickets' },
    { key: 'support', href: '/platform/support' }] },
  { group: 'revenue', items: [{ key: 'plans', href: '/platform/plans' }, { key: 'billing', href: '/platform/billing' },
    { key: 'aiUsage', href: '/platform/ai/usage' }, { key: 'aiPrices', href: '/platform/ai/prices' }] },
  { group: 'operations', items: [{ key: 'health', href: '/platform/health' }, { key: 'whatsapp', href: '/platform/whatsapp' },
    { key: 'voice', href: '/platform/voice' },
    { key: 'shopDomains', href: '/platform/shop-domains' },
    { key: 'status', href: '/platform/status' },
    { key: 'audit', href: '/platform/audit' }] },
  { group: 'administration', items: [{ key: 'team', href: '/platform/team' }, { key: 'announcements', href: '/platform/announcements' },
    { key: 'ai', href: '/platform/ai' }, { key: 'demo', href: '/platform/demo' }] },
];

const ICONS: Record<ConsoleNavKey, LucideIcon> = {
  overview: LayoutDashboard, tenants: Building2, tickets: Ticket, support: LifeBuoy, plans: Layers, billing: ReceiptText,
  health: Activity, audit: ScrollText, team: Users, announcements: Megaphone, ai: Sparkles, aiUsage: CircleDollarSign,
  aiPrices: Tags, demo: MonitorPlay, whatsapp: MessageCircle, voice: PhoneCall, shopDomains: Globe, status: RadioTower,
};

const brandSrcSet = (name: string) => `/brand/${name}@1x.webp 1x, /brand/${name}@2x.webp 2x, /brand/${name}@3x.webp 3x`;

function activeKey(pathname: string): ConsoleNavKey | null {
  if (pathname === '/platform' || pathname === '/platform/') return 'overview';
  // Owner pages are opened from Subscribers.
  if (pathname.startsWith('/platform/owners')) return 'tenants';
  // The longest matching link wins (/platform/ai/usage is AI usage, not AI keys).
  let best: { key: ConsoleNavKey; href: string } | null = null;
  for (const { items } of CONSOLE_NAV) for (const item of items) {
    if (item.key === 'overview' || !(pathname === item.href || pathname.startsWith(`${item.href}/`))) continue;
    if (!best || item.href.length > best.href.length) best = item;
  }
  return best?.key ?? null;
}

function Brand({ className }: { className?: string }) {
  const t = useTranslations('Platform');
  return (
    <Link href="/platform" aria-label={t('title')} className={cn('flex items-center gap-2.5 rounded-lg', className)}>
      {/* eslint-disable @next/next/no-img-element -- fixed-size lossless srcset, as in the app sidebar */}
      <img src="/brand/bodhinox-connect-light@2x.webp" srcSet={brandSrcSet('bodhinox-connect-light')} alt="" width={120} height={38} className="h-[38px] w-auto dark:hidden" />
      <img src="/brand/bodhinox-connect-dark@2x.webp" srcSet={brandSrcSet('bodhinox-connect-dark')} alt="" width={120} height={38} className="hidden h-[38px] w-auto dark:block" />
      {/* eslint-enable @next/next/no-img-element */}
    </Link>
  );
}

function Nav({ allowed, current, onNavigate }: { allowed: ConsoleNavKey[]; current: ConsoleNavKey | null; onNavigate?: () => void }) {
  const t = useTranslations('Platform');
  return (
    <nav aria-label={t('navLabel')} className="flex-1 overflow-y-auto px-3 pb-3">
      {CONSOLE_NAV.map(({ group, items }) => {
        const shown = items.filter((item) => allowed.includes(item.key));
        if (shown.length === 0) return null;
        return (
          <div key={group}>
            {group !== 'top' && (
              <p className="text-muted-foreground/80 mt-5 mb-1 px-3 text-[11px] font-semibold tracking-[0.02em]">{t(`navGroups.${group}`)}</p>
            )}
            <ul className="flex flex-col gap-0.5">
              {shown.map(({ key, href }) => {
                const Icon = ICONS[key];
                const active = current === key;
                return (
                  <li key={key}>
                    <Link href={href} onClick={onNavigate} aria-current={active ? 'page' : undefined} data-nav-console={key}
                      className={cn(
                        'studio-sidebar-link flex min-h-11 items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 lg:min-h-9',
                        active
                          ? 'bg-sidebar-accent text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_14px_rgb(0_0_0/0.05)] dark:shadow-none'
                          : 'text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground',
                      )}>
                      <Icon className={cn('size-[18px] shrink-0', active && 'text-primary')} aria-hidden />
                      <span className="flex-1 truncate">{t(`nav.${key}`)}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

function AdminFooter({ email, role }: { email: string; role: PlatformRole }) {
  const t = useTranslations('Platform');
  return (
    <div className="border-sidebar-border shrink-0 border-t px-3 pt-3 pb-3">
      <div className="flex items-center gap-3 px-2 py-1.5">
        <Initials email={email} />
        <div className="min-w-0 flex-1">
          <p className="text-foreground truncate text-[13px] font-medium" title={email}>{email}</p>
          <span className="bg-primary-soft-2 text-primary mt-0.5 inline-flex h-5 items-center rounded-md px-1.5 text-[11px] font-semibold">
            {t(`roles.${role}`)}
          </span>
        </div>
      </div>
      <Link href="/dashboard"
        className="studio-sidebar-link text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground mt-1 flex min-h-11 items-center gap-3 rounded-lg px-3 text-[13px] font-medium lg:min-h-9">
        <ArrowLeft className="size-4" aria-hidden />
        {t('backToApp')}
      </Link>
    </div>
  );
}

export function ConsoleShell({ allowed, email, role, children }: {
  allowed: ConsoleNavKey[];
  email: string;
  role: PlatformRole;
  children: React.ReactNode;
}) {
  const t = useTranslations('Platform');
  const pathname = usePathname();
  const current = activeKey(pathname);
  // The menu sheet (below 1024px); a nav link closes it.
  const [open, setOpen] = useState(false);

  return (
    <div className="studio-shell bg-background flex h-dvh overflow-hidden">
      <aside aria-label={t('title')} className="studio-sidebar bg-sidebar text-sidebar-foreground hidden h-full w-[240px] shrink-0 flex-col lg:flex">
        <div className="flex h-16 shrink-0 items-center px-5">
          <Brand />
        </div>
        <p className="text-muted-foreground px-6 pb-1 text-[11px] font-semibold tracking-[0.06em] uppercase">{t('consoleLabel')}</p>
        <Nav allowed={allowed} current={current} />
        <AdminFooter email={email} role={role} />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="studio-header border-border flex h-14 shrink-0 items-center gap-3 border-b px-4 lg:hidden">
          <Button type="button" variant="ghost" size="icon" className="-ml-1 size-11" aria-label={t('openMenu')} aria-expanded={open}
            onClick={() => setOpen(true)}>
            <Menu className="size-5" aria-hidden />
          </Button>
          <span className="text-headline text-foreground min-w-0 flex-1 truncate">{current ? t(`nav.${current}`) : t('consoleLabel')}</span>
          <Brand className="shrink-0 [&_img]:h-8" />
        </div>
        <main className="studio-main relative flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-6 xl:px-9 xl:py-8">
          {children}
        </main>
      </div>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left" size="sm" className="bg-sidebar flex flex-col gap-0 p-0 data-[side=left]:w-[min(20rem,85vw)] data-[side=left]:sm:w-80">
          <SheetTitle className="sr-only">{t('navLabel')}</SheetTitle>
          <div className="flex h-16 shrink-0 items-center px-5"><Brand /></div>
          <p className="text-muted-foreground px-6 pb-1 text-[11px] font-semibold tracking-[0.06em] uppercase">{t('consoleLabel')}</p>
          <Nav allowed={allowed} current={current} onNavigate={() => setOpen(false)} />
          <AdminFooter email={email} role={role} />
        </SheetContent>
      </Sheet>
    </div>
  );
}

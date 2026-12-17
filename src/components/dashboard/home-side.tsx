'use client';

// Home's right-hand column: the business (name, number and plan), how much of
// the plan is used, and the tools that bring customers in. Display only; the
// server enforces every limit and permission.

import { useMemo, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronRight, QrCode } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { buttonVariants } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { planAllows, type PlanView } from '@/lib/billing/client';
import type { LimitKey } from '@/lib/billing/entitlements-catalogue';
import { channelSettingsPath } from '@/lib/channels/routes';
import { encodeQr, qrSvgPath } from '@/lib/qr/encode';
import { cn } from '@/lib/utils';
import { waMeDigits, waMeLink } from '@/lib/whatsapp/chat-link';

const CARD = 'border-border bg-card rounded-xl border';
const TITLE = 'text-foreground text-[15px] font-semibold tracking-tight';
const PLAN_PATH = '/settings?tab=plan';

/** The workspace: its name, WhatsApp number and plan. `plan` is undefined while loading and null when unreadable. */
export function BusinessCard({ number, whatsapp, plan }: { number: string | null; whatsapp: boolean; plan: PlanView | null | undefined }) {
  const t = useTranslations('Dashboard.business');
  const { account } = useAuth();
  const canEdit = useCan('edit-settings');
  const name = account?.name?.trim();
  return (
    <section className={CARD} aria-label={t('title')} data-support-area="home.business">
      <div className="flex items-center gap-3 p-4 sm:p-5">
        <span aria-hidden className="bg-primary/10 text-primary flex size-12 shrink-0 items-center justify-center rounded-xl text-lg font-semibold">
          {name ? [...name][0].toUpperCase() : ''}
        </span>
        <div className="min-w-0 flex-1">
          {name ? <h2 title={name} className="text-foreground truncate text-[15px] font-semibold tracking-tight">{name}</h2> : <Skeleton className="h-5 w-32" />}
          {number && <p className="text-muted-foreground mt-0.5 text-[13px] tabular-nums">{number}</p>}
        </div>
      </div>
      {plan !== null && (
        <div className="border-border flex min-h-12 items-center justify-between gap-3 border-t px-4 py-2 text-sm sm:px-5">
          <span className="text-muted-foreground">{t('plan')}</span>
          {plan ? <span className="text-foreground min-w-0 truncate font-semibold">{plan.planName}</span> : <Skeleton className="h-4 w-20" />}
        </div>
      )}
      {canEdit && (
        <Link href={whatsapp ? channelSettingsPath('whatsapp') : '/settings'}
          className="border-border text-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex min-h-12 items-center justify-between gap-3 rounded-b-xl border-t px-4 py-2 text-sm font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset sm:px-5">
          {t(whatsapp ? 'profile' : 'settings')}
          <ChevronRight aria-hidden className="text-muted-foreground size-4 shrink-0" />
        </Link>
      )}
    </section>
  );
}

const METERS = ['messages_monthly', 'contacts', 'ai_messages'] as const satisfies readonly LimitKey[];

/** Messages sent, contacts and AI credits against the plan's limits; "Upgrade" shows once one is nearly used, to who can change the plan. */
export function PlanUsageCard({ plan, onRetry }: { plan: PlanView | null | undefined; onRetry: () => void }) {
  const t = useTranslations('Dashboard.usage');
  const tPlan = useTranslations('Settings.plan');
  const format = useFormatter();
  const canChangePlan = useCan('edit-settings');
  const nearlyUsed = !!plan && METERS.some((key) => { const limit = plan.limits[key]; return limit !== null && (plan.usage[key] ?? 0) >= limit * 0.8; });
  const amount = (n: number) => format.number(n, { maximumFractionDigits: 1 });
  return (
    <section className={cn(CARD, 'p-4 sm:p-5')} aria-label={t('title')} data-support-area="home.plan-usage">
      <div className="flex items-center justify-between gap-3">
        <h2 className={TITLE}>{t('title')}</h2>
        <Link href={PLAN_PATH} className="text-primary inline-flex min-h-9 items-center text-[13px] font-medium hover:underline pointer-coarse:min-h-11">{t('seeAll')}</Link>
      </div>
      {plan === null ? <InlineError message={tPlan('loadFailed')} onRetry={onRetry} /> : (
        <ul className="mt-4 space-y-4" aria-busy={!plan || undefined}>
          {METERS.map((key) => {
            if (!plan) return <li key={key}><Skeleton className="h-9 w-full" /></li>;
            const used = plan.usage[key] ?? 0;
            const limit = plan.limits[key];
            const percent = limit === null ? 0 : limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
            return (
              <li key={key} className="space-y-2">
                <p className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="text-muted-foreground min-w-0">{tPlan(`limits.${key}`)}</span>
                  <span className="text-foreground shrink-0 font-semibold tabular-nums">
                    {amount(used)} <span className="text-muted-foreground font-normal">/ {limit === null ? tPlan('unlimited') : amount(limit)}</span>
                  </span>
                </p>
                {limit === null ? (
                  // No limit to run towards: a full, quiet bar.
                  <div aria-hidden className="bg-primary/20 h-2 rounded-full" />
                ) : (
                  <div role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={tPlan(`limits.${key}`)}
                    aria-valuetext={`${amount(used)} / ${amount(limit)}`} className="bg-muted h-2 overflow-hidden rounded-full">
                    <div className={cn('h-full rounded-full', percent >= 100 ? 'bg-red-500' : percent >= 80 ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${percent}%` }} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {nearlyUsed && canChangePlan && (
        <Link href={PLAN_PATH} className={cn(buttonVariants({ variant: 'outline' }), 'mt-4 min-h-11 w-full sm:min-h-9')}>{t('upgrade')}</Link>
      )}
    </section>
  );
}

/** A small browser window, for the website and shop pictures. */
function Window({ children }: { children: ReactNode }) {
  return (
    <span className="border-border bg-card flex size-full flex-col overflow-hidden rounded-lg border">
      <span className="border-border bg-muted flex h-3.5 shrink-0 items-center gap-1 border-b px-1.5">
        {[0, 1, 2].map((dot) => <span key={dot} className="bg-muted-foreground/40 size-1 rounded-full" />)}
      </span>
      <span className="relative flex-1">{children}</span>
    </span>
  );
}

function QrPicture({ number }: { number: string | null }) {
  const digits = waMeDigits(number);
  const modules = useMemo(() => (digits ? encodeQr(waMeLink(digits)) : null), [digits]);
  if (!modules) return <span className="bg-primary/10 text-primary flex size-full items-center justify-center rounded-lg"><QrCode className="size-8" /></span>;
  const size = modules.length + 4;
  return (
    <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="border-border size-full rounded-lg border bg-white">
      <path d={qrSvgPath(modules, 2)} fill="#000" />
    </svg>
  );
}

function WebsitePicture() {
  return (
    <Window>
      <span className="bg-muted absolute top-2 left-2 h-1.5 w-10 rounded-full" />
      <span className="bg-muted absolute top-5 left-2 h-1.5 w-14 rounded-full" />
      <span className="bg-muted absolute top-8 left-2 h-1.5 w-8 rounded-full" />
      <ChannelGlyph channel="whatsapp" className="absolute right-1.5 bottom-1.5 size-6" />
    </Window>
  );
}

function StorePicture() {
  return (
    <Window>
      <span className="grid h-full grid-cols-2 gap-1 p-1.5">
        {['tan', 'blue'].map((tote) => (
          // Our own small renders, already sized for these cards.
          // eslint-disable-next-line @next/next/no-img-element
          <img key={tote} src={`/brand/login/tote-${tote}.webp`} alt="" width={720} height={480} className="size-full rounded-[4px] object-cover" />
        ))}
      </span>
    </Window>
  );
}

/** WhatsApp link and QR code, website chat button and online store, as this workspace's channels, plan and role allow. */
export function ToolCards({ plan, whatsapp, number }: { plan: PlanView | null; whatsapp: boolean; number: string | null }) {
  const t = useTranslations('Dashboard.tools');
  const canEdit = useCan('edit-settings');
  // The link, its QR code and the website button are on the WhatsApp settings page, which admins edit.
  const links = whatsapp && canEdit;
  const tools = [
    ...(links ? [{ key: 'link', href: channelSettingsPath('whatsapp'), picture: <QrPicture number={number} /> }] : []),
    ...(links ? [{ key: 'website', href: channelSettingsPath('whatsapp'), picture: <WebsitePicture /> }] : []),
    ...(planAllows(plan, 'storefront') ? [{ key: 'store', href: '/commerce/store', picture: <StorePicture /> }] : []),
  ];
  if (!tools.length) return null;
  return (
    <ul aria-label={t('title')} data-support-area="home.tools" className="grid gap-3 sm:max-lg:col-span-2 sm:max-lg:grid-cols-2">
      {tools.map(({ key, href, picture }) => (
        <li key={key} className="sm:max-lg:last:odd:col-span-2">
          <Link href={href} className={cn(CARD, 'hover:bg-muted/40 focus-visible:ring-ring/50 flex h-full items-center gap-4 p-4 outline-none transition-colors duration-150 focus-visible:ring-2')}>
            <span aria-hidden className="size-20 shrink-0">{picture}</span>
            <span className="min-w-0 flex-1">
              <span className="text-foreground block text-[15px] leading-snug font-semibold tracking-tight">{t(`${key}.title`)}</span>
              <span className="text-muted-foreground mt-0.5 block text-[13px] leading-snug">{t(`${key}.sub`)}</span>
            </span>
            <ChevronRight aria-hidden className="text-muted-foreground size-4 shrink-0" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

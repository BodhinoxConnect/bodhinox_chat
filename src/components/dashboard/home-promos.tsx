'use client';

// Home's large cards: one job each, a small moving picture of the result and one
// button. Side by side where there is room; a card alone is a wide banner, words left and picture right.
// The pictures are examples built from the app's own chat skin.

import Link from 'next/link';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { CheckCheck, Pause, Play } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { PHONE_SKIN } from '@/components/flows/phone-frame';
import { buttonVariants } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { planAllows, type PlanView } from '@/lib/billing/client';
import { channelPath } from '@/lib/channels/routes';
import { cn } from '@/lib/utils';

import css from './home-promos.module.css';

const wa = PHONE_SKIN.whatsapp;

function Photo({ src, className }: { src: string; className?: string }) {
  // Our own small renders, already sized for these cards.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={720} height={480} className={cn('object-cover', className)} />;
}

/** One campaign message goes out to several customers, and their answers come back. */
function CampaignPicture() {
  const t = useTranslations('Dashboard.promos.campaign');
  const people = [['P', 'reply', '52px'], ['M', 'reply2', '0px'], ['A', 'reply3', '-52px']] as const;
  return (
    <div className={cn('h-full', wa.wallpaper)}>
      <div className={cn('relative flex h-full items-center px-4 py-3', css.stage)}>
        <div className={cn('w-36 overflow-hidden rounded-xl rounded-ee-sm p-1', wa.outgoing, css.message)}>
          <Photo src="/brand/login/tote-tan.webp" className="aspect-[3/2] w-full rounded-lg" />
          <p className="px-2 pt-1.5 pb-1 text-[13px] leading-snug">{t('message')}</p>
          <p className={cn('border-t py-1.5 text-center text-[13px] font-medium', wa.line, wa.action)}>{t('cta')}</p>
        </div>
        <ul className="absolute inset-y-0 end-4 flex flex-col pointer-coarse:end-14 items-end justify-center gap-4">
          {people.map(([initial, reply, from]) => (
            <li key={reply} className={cn('relative flex items-center gap-2', css.person)} style={{ '--from': from } as CSSProperties}>
              <span className={cn('rounded-xl rounded-es-sm px-2.5 py-1.5 text-[13px] whitespace-nowrap', wa.incoming, css.reply)}>{t(reply)}</span>
              <span className={cn('bg-card text-foreground relative flex size-9 items-center justify-center rounded-full text-[13px] font-semibold shadow-sm', css.avatar)}>
                {initial}
                <CheckCheck className={cn('absolute -end-1 -bottom-1 size-4 rounded-full bg-[#53bdeb] p-0.5 text-white', css.tick)} strokeWidth={3} />
              </span>
              <span className={cn('absolute end-0 size-9 overflow-hidden rounded-lg border-2 border-white shadow-md', css.copy)}><Photo src="/brand/login/tote-tan.webp" className="size-full" /></span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** A feed ad is tapped and the WhatsApp chat opens. */
function AdPicture() {
  const t = useTranslations('Dashboard.promos.ads');
  const { account } = useAuth();
  const name = account?.name?.trim() || t('business');
  const who = (sub: string) => (
    <div className="flex items-center gap-2 px-3 py-2">
      <span className="bg-primary/10 text-primary flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">{[...name][0].toUpperCase()}</span>
      <span className="min-w-0 leading-tight">
        <span className="text-foreground block truncate text-[13px] font-semibold">{name}</span>
        <span className="text-muted-foreground block text-xs">{sub}</span>
      </span>
    </div>
  );
  return (
    <div className="h-full bg-gradient-to-br from-sky-300 to-violet-300 dark:from-sky-900 dark:to-violet-900">
      <div className={cn('flex h-full items-end justify-center px-4 pt-3', css.stage)}>
        <div className={cn('border-border bg-card relative w-full max-w-[10.75rem] overflow-hidden rounded-t-xl border border-b-0', css.screen)}>
          {who(t('sponsored'))}
          <Photo src="/brand/login/tote-blue.webp" className="aspect-[3/2] w-full" />
          <div className="relative flex items-center justify-between gap-2 px-2.5 py-2">
            <span className="text-foreground min-w-0 truncate text-[13px] font-medium">{t('cta')}</span>
            <span className={cn('flex', css.pressed)}><ChannelGlyph channel="whatsapp" className="size-6" /></span>
            <span className={cn('absolute end-1.5 bottom-0.5 size-8 rounded-full border-2 border-white bg-black/30 shadow-md', css.finger)} />
          </div>
          <div className={cn('bg-card absolute inset-0 flex flex-col', css.chat)}>
            <div className="border-border border-b">{who('WhatsApp')}</div>
            <div className={cn('relative flex flex-1 flex-col gap-2 p-3 text-[13px] leading-snug', wa.wallpaper)}>
              <p className={cn('max-w-[85%] self-end rounded-xl rounded-ee-sm px-2.5 py-1.5', wa.outgoing, css.ask)}>{t('ask')}</p>
              <div className="relative">
                <span className={cn('absolute flex gap-1 rounded-xl rounded-es-sm px-3 py-2.5', wa.incoming, css.typing)}>{[0, 1, 2].map((i) => <i key={i} className="size-1.5 rounded-full bg-current opacity-50" />)}</span>
                <p className={cn('w-fit max-w-[85%] rounded-xl rounded-es-sm px-2.5 py-1.5', wa.incoming, css.answer)}>{t('answer')}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PromoCard({ title, sub, href, action, filled, wide, children }: {
  title: string; sub: string; href: string; action: string; filled: boolean; /** It is the only card. */ wide: boolean; children: ReactNode;
}) {
  const t = useTranslations('Dashboard.promos');
  const [paused, setPaused] = useState(false);
  return (
    <article data-paused={paused || undefined} data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'group flex flex-col overflow-hidden max-sm:w-[85%] max-sm:shrink-0 max-sm:snap-start max-sm:only:w-full', wide && '@xl:flex-row')}>
      <div className={cn('relative h-52 overflow-hidden', wide && '@xl:order-last @xl:h-auto @xl:min-h-52 @xl:flex-1')}>
        <div aria-hidden className="h-full">{children}</div>
        {/* There for a mouse over the card, the keyboard and touch, out of the way otherwise. */}
        <button type="button" onClick={() => setPaused((value) => !value)} aria-label={paused ? t('play') : t('pause')}
          className="text-foreground bg-card/90 focus-visible:ring-ring absolute top-2 end-2 grid size-8 place-items-center rounded-full opacity-0 shadow-sm transition-opacity outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 motion-reduce:hidden pointer-coarse:size-11 pointer-coarse:opacity-100">
          {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
        </button>
      </div>
      <div className={cn('flex flex-1 flex-col items-start gap-4 p-4', wide && '@xl:w-[17rem] @xl:flex-none @xl:justify-center @xl:p-5')}>
        <div className={cn('flex-1', wide && '@xl:flex-none')}>
          <h2 className="text-foreground text-xl leading-snug font-semibold tracking-tight text-pretty">{title}</h2>
          <p className="text-muted-foreground mt-1.5 text-[15px] leading-relaxed">{sub}</p>
        </div>
        <Link href={href} className={cn(buttonVariants({ size: 'lg', variant: filled ? 'default' : 'outline' }), !filled && 'max-lg:bg-secondary', 'max-sm:w-full')}>{action}</Link>
      </div>
    </article>
  );
}

/** The cards this member and plan can use, in order. Both are WhatsApp's. */
export function usePromos(plan: PlanView | null, whatsapp: boolean): ('campaign' | 'ads')[] {
  const canSend = useCan('send-messages');
  if (!whatsapp || !canSend) return [];
  return [...(planAllows(plan, 'broadcasts') ? ['campaign' as const] : []), ...(planAllows(plan, 'meta_ads') ? ['ads' as const] : [])];
}

const PROMO = {
  campaign: { href: '/broadcasts/new', Picture: CampaignPicture },
  ads: { href: channelPath('whatsapp', 'ads'), Picture: AdPicture },
};

/** `lead`: the first card holds the page's one filled button. */
export function PromoCards({ promos, lead }: { promos: ('campaign' | 'ads')[]; lead: boolean }) {
  const t = useTranslations('Dashboard.promos');
  if (!promos.length) return null;
  return (
    <div className="@container" data-support-area="home.promos">
      {/* On phones the cards are swiped. */}
      <div className={cn('grid gap-5 max-sm:-mx-4 max-sm:flex max-sm:snap-x max-sm:snap-mandatory max-sm:scroll-px-4 max-sm:gap-3 max-sm:overflow-x-auto max-sm:overscroll-x-contain max-sm:px-4 max-sm:pb-1 max-sm:[scrollbar-width:none] max-sm:[&::-webkit-scrollbar]:hidden', promos.length > 1 && '@xl:grid-cols-2')}>
        {promos.map((key, i) => {
          const { href, Picture } = PROMO[key];
          return (
            <PromoCard key={key} title={t(`${key}.title`)} sub={t(`${key}.sub`)} action={t(`${key}.action`)} href={href} filled={lead && i === 0} wide={promos.length === 1}>
              <Picture />
            </PromoCard>
          );
        })}
      </div>
    </div>
  );
}

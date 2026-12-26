'use client';

// Home's large cards: one job each, a small moving picture of the result and one
// button. Side by side where there is room; a card alone is a wide banner, words left and picture right.
// The pictures are examples built from the app's own chat skin.

import Link from 'next/link';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { CheckCheck, Pause, Play, SquareArrowOutUpRight } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { PHONE_SKIN } from '@/components/flows/phone-frame';
import { buttonVariants } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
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

/** One campaign message goes out to several customers, and their answers come back beside it. */
function CampaignPicture() {
  const t = useTranslations('Dashboard.promos.campaign');
  const people = [['Priya', 'reply', '52px'], ['Ravi', 'reply2', '0px'], ['Arjun', 'reply3', '-52px']] as const;
  return (
    <div className={cn('flex h-full justify-center px-4 py-3', wa.wallpaper)}>
      <div className={cn('flex h-full w-full max-w-96 items-center gap-3', css.stage)}>
        <div className={cn('w-36 shrink-0 overflow-hidden rounded-xl rounded-ee-sm p-1 shadow-sm', wa.outgoing, css.message)}>
          <Photo src="/brand/login/tote-tan.webp" className="aspect-video w-full rounded-lg" />
          <p className="flow-root px-1.5 pt-1.5 pb-1 text-[13px] leading-snug">
            {t('message')}
            <span className={cn('float-end mt-0.5 ms-1.5 flex items-center gap-0.5 text-xs', wa.muted)}>9:41 <CheckCheck className={cn('size-3.5', wa.action)} /></span>
          </p>
          <p className={cn('flex items-center justify-center gap-1.5 border-t py-1.5 text-[13px] font-medium', wa.line, wa.action)}><SquareArrowOutUpRight className="size-3.5 shrink-0" />{t('cta')}</p>
        </div>
        <ul className="flex min-w-0 flex-1 flex-col gap-2">
          {people.map(([name, reply, from]) => (
            <li key={reply} className={cn('relative', css.person)} style={{ '--from': from } as CSSProperties}>
              <div className={cn('flex items-center gap-2 rounded-xl p-2', wa.incoming, css.row)}>
                <span className="bg-primary/10 text-primary grid size-8 shrink-0 place-items-center rounded-full text-[13px] font-semibold">{name[0]}</span>
                <span className={cn('min-w-0 flex-1 text-[13px] leading-snug', css.words)}>
                  <span className="block truncate font-semibold">{name}</span>
                  <span className="relative block h-[1.375em]">
                    <CheckCheck className={cn('absolute top-0.5 start-0 size-3.5', wa.action, css.tick)} />
                    <span className={cn('block truncate', wa.muted, css.reply)}>{t(reply)}</span>
                  </span>
                </span>
              </div>
              <span className={cn('absolute start-2 top-2 size-8 overflow-hidden rounded-lg border-2 border-white shadow-md', css.copy)}><Photo src="/brand/login/tote-tan.webp" className="size-full" /></span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** A feed ad is tapped and the WhatsApp chat opens beside it. */
function AdPicture() {
  const t = useTranslations('Dashboard.promos.ads');
  const { account } = useAuth();
  const name = account?.name?.trim() || t('business');
  return (
    <div className="bg-primary/10 flex h-full justify-center px-4 py-3">
      <div className={cn('relative flex h-full w-full max-w-96 gap-3', css.stage)}>
        <div className={cn('bg-card flex h-full w-42 shrink-0 flex-col overflow-hidden rounded-xl shadow-sm', css.ad)}>
          <div className="flex items-center gap-2 px-2.5 py-2">
            <span className="bg-primary/10 text-primary grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold">{[...name][0].toUpperCase()}</span>
            <span className="min-w-0 leading-tight">
              <span className="text-foreground block truncate text-[13px] font-semibold">{name}</span>
              <span className="text-muted-foreground block text-xs">{t('sponsored')}</span>
            </span>
          </div>
          <Photo src="/brand/login/tote-blue.webp" className="min-h-0 w-full flex-1" />
          <div className="relative flex items-center justify-between gap-1 px-2 py-2">
            <span className="text-foreground min-w-0 truncate text-[13px] font-medium">{t('cta')}</span>
            <span className={cn('flex', css.pressed)}><ChannelGlyph channel="whatsapp" className="size-5" /></span>
            <span className={cn('absolute end-1 bottom-0.5 size-8 rounded-full border-2 border-white bg-black/30 shadow-md', css.finger)} />
          </div>
        </div>
        <div className={cn('bg-card flex h-full min-w-0 flex-1 flex-col overflow-hidden rounded-xl shadow-sm', css.chat)}>
          <p className="text-foreground flex items-center gap-1.5 px-2.5 py-1.5 text-[13px] font-semibold"><ChannelGlyph channel="whatsapp" className="size-4" />WhatsApp</p>
          <div className={cn('flex flex-1 flex-col gap-1.5 p-2 text-[13px] leading-snug', wa.wallpaper)}>
            <p className={cn('max-w-[92%] self-end rounded-xl rounded-ee-sm px-2.5 py-1.5', wa.outgoing, css.ask)}>{t('ask')}</p>
            <div className="relative">
              <span className={cn('absolute flex gap-1 rounded-xl rounded-es-sm px-3 py-2.5', wa.incoming, css.typing)}>{[0, 1, 2].map((i) => <i key={i} className="size-1.5 rounded-full bg-current opacity-50" />)}</span>
              <p className={cn('w-fit max-w-[92%] rounded-xl rounded-es-sm px-2.5 py-1.5', wa.incoming, css.answer)}>{t('answer')}</p>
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
    <article data-paused={paused || undefined} data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'group relative flex flex-col overflow-hidden max-sm:w-[85%] max-sm:shrink-0 max-sm:snap-start max-sm:only:w-full', wide && '@xl:flex-row')}>
      <div className={cn('h-52 overflow-hidden', wide && '@xl:order-last @xl:h-auto @xl:min-h-52 @xl:flex-1')}>
        <div aria-hidden className="h-full">{children}</div>
      </div>
      {/* There for a mouse over the card, the keyboard, out of the way otherwise. On touch it stays, beside the card's action. */}
      <button type="button" onClick={() => setPaused((value) => !value)} aria-label={paused ? t('play') : t('pause')}
        className="text-foreground bg-card/90 focus-visible:ring-ring absolute top-2 end-2 grid size-8 place-items-center rounded-full opacity-0 shadow-sm transition-opacity outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 motion-reduce:hidden pointer-coarse:top-auto pointer-coarse:end-4 pointer-coarse:bottom-4 pointer-coarse:size-11 pointer-coarse:bg-secondary pointer-coarse:opacity-100 pointer-coarse:shadow-none">
        {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
      </button>
      <div className={cn('flex flex-1 flex-col items-start gap-4 p-4', wide && '@xl:w-[17rem] @xl:flex-none @xl:justify-center @xl:p-5')}>
        <div className={cn('flex-1', wide && '@xl:flex-none')}>
          <h2 className="text-foreground text-xl leading-snug font-semibold tracking-tight text-pretty">{title}</h2>
          <p className="text-muted-foreground mt-1.5 text-[15px] leading-relaxed">{sub}</p>
        </div>
        <Link href={href} className={cn(buttonVariants({ size: 'lg', variant: filled ? 'default' : 'outline' }), !filled && 'max-lg:bg-secondary', 'max-sm:w-full motion-safe:pointer-coarse:max-sm:w-[calc(100%-3.5rem)]')}>{action}</Link>
      </div>
    </article>
  );
}

/** The cards this member and plan can use, in order. Both are WhatsApp's. */
export function usePromos(plan: PlanView | null, whatsapp: boolean): ('campaign' | 'ads')[] {
  const canSendFeature = useFeature('campaigns.send');
  const canSend = useCan('send-messages', 'campaigns') && canSendFeature;
  const canAdvertise = useCan('send-messages', 'ads');
  if (!whatsapp) return [];
  return [...(canSend && planAllows(plan, 'broadcasts') ? ['campaign' as const] : []), ...(canAdvertise && planAllows(plan, 'meta_ads') ? ['ads' as const] : [])];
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

'use client';

import { memo, useEffect, useRef, useState } from 'react';
import { Check, MessageCircleReply, Pause, Play, ShoppingBag, UserPlus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { cn } from '@/lib/utils';
import { SCENE, ScenePhone, sceneTime } from './scene-phone';
import styles from './auth-scene.module.css';

/** The film's clock, in ms. */
const TICK = 70;

/** The messages that keep arriving on both sides of the phone; each gets its tick on the way up. */
const ASKS = [
  { text: 'ask1', who: 'A', channel: 'whatsapp', tone: 'bg-[#7a5af0]' },
  { text: 'ask2', who: 'R', channel: 'instagram', tone: 'bg-[#c2452c]' },
  { text: 'ask3', who: 'S', channel: 'whatsapp', tone: 'bg-[#0f7d72]' },
  { text: 'ask4', who: 'K', channel: 'whatsapp', tone: 'bg-[#9a6212]' },
  { text: 'ask5', who: 'N', channel: 'instagram', tone: 'bg-[#2f6fd0]' },
  { text: 'ask6', who: 'D', channel: 'whatsapp', tone: 'bg-[#b83280]' },
] as const;

const Stream = memo(function Stream({ side }: { side: 'left' | 'right' }) {
  const t = useTranslations('LoginPage.scene');
  return (
    <div className={cn(styles.stream, side === 'left' ? 'right-[411px] items-end' : 'left-[411px] items-start')}>
      {ASKS.filter((_, index) => (index % 2 === 0) === (side === 'left')).map((ask, index) => (
        <div key={ask.text} className={styles.ask} style={{ animationDelay: `${-7 * index - (side === 'left' ? 2 : 5.5)}s` }}>
          <span className={cn('relative flex size-7 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold text-white', ask.tone)}>
            {ask.who}
            <ChannelGlyph channel={ask.channel} className="absolute -right-1 -bottom-1 size-3.5 ring-2 ring-white dark:ring-[#3a312b]" />
          </span>
          <span className="whitespace-nowrap">{t(ask.text)}</span>
          <span className={styles.tick}><span><Check className="size-3" strokeWidth={3.5} /></span></span>
        </div>
      ))}
    </div>
  );
});

/** A result that pops out of the phone. */
function Card({ on, side, className, tone, icon: Icon, title, detail }: {
  on: boolean; side: 'left' | 'right'; className: string; tone: string; icon: typeof Check; title: string; detail: string;
}) {
  return (
    <div className={cn(styles.card, on ? styles.cardOn : side === 'left' ? styles.cardLeft : styles.cardRight, className)}>
      <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-full text-white', tone)}><Icon className="size-[18px]" strokeWidth={2.4} /></span>
      <span className="leading-tight whitespace-nowrap">
        <span className="block text-[13px] font-semibold">{title}</span>
        <span className="mt-0.5 block text-[12px] text-black/60 dark:text-white/65">{detail}</span>
      </span>
    </div>
  );
}

/**
 * The brand side's short film: an offer becomes a paid order on WhatsApp, a comment becomes one on
 * Instagram, and both land in the day's sales. One clock drives it, so Pause stops everything.
 * Illustration only: sample shop, names and prices.
 */
export function AuthScene() {
  const t = useTranslations('LoginPage.scene');
  const [now, setNow] = useState(0);
  const [paused, setPaused] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const clock = useRef(0);

  useEffect(() => {
    if (paused) return;
    // With reduced motion one finished moment shows, still.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const timer = window.setTimeout(() => setNow(SCENE.still), 0);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setInterval(() => {
      // Nothing runs while the picture is hidden (small screens).
      if (!stage.current?.offsetParent) return;
      clock.current = (clock.current + TICK) % SCENE.end;
      setNow(sceneTime(clock.current));
    }, TICK);
    return () => window.clearInterval(timer);
  }, [paused]);

  // The phone leans a little towards the pointer.
  useEffect(() => {
    if (paused || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const lean = (event: PointerEvent) => {
      stage.current?.style.setProperty('--lean-x', (event.clientX / window.innerWidth - 0.5).toFixed(3));
      stage.current?.style.setProperty('--lean-y', (event.clientY / window.innerHeight - 0.5).toFixed(3));
    };
    window.addEventListener('pointermove', lean, { passive: true });
    return () => window.removeEventListener('pointermove', lean);
  }, [paused]);

  const during = (from: number, to: number) => now >= from && now < to;
  return (
    <>
      <button type="button" onClick={() => setPaused((value) => !value)} aria-label={paused ? t('play') : t('pause')}
        className="absolute top-10 right-6 flex size-9 items-center justify-center rounded-full bg-white text-[#3b1d08] shadow-sm outline-none hover:bg-white/80 focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:hidden dark:bg-[#3a312b] dark:text-[#ffe9d6] dark:hover:bg-[#463c35]">
        {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
      </button>
      <div aria-hidden className={cn('relative mt-5 min-h-0 flex-1', styles.room)} data-paused={paused || undefined}>
        <div ref={stage} className={styles.stage}>
          <Stream side="left" />
          <Stream side="right" />
          <div className={styles.rise}>
            <div className={styles.lean}>
              <ScenePhone now={now} />
            </div>
          </div>
          <Card on={during(SCENE.lead, SCENE.instagram - 300)} side="right" className="top-[96px] left-[380px]" tone="bg-[#0071e3]" icon={UserPlus} title={t('leadTitle')} detail={t('leadDetail')} />
          <Card on={during(SCENE.order, SCENE.instagram)} side="left" className="top-[330px] right-[388px]" tone="bg-[#1f9d4d]" icon={ShoppingBag} title={t('orderTitle')} detail={t('orderDetail')} />
          <Card on={during(SCENE.answered, SCENE.sales - 300)} side="left" className="top-[150px] right-[388px]" tone="bg-[#d65f10]" icon={MessageCircleReply} title={t('answeredTitle')} detail={t('answeredDetail')} />
          <Card on={during(SCENE.directOrder, SCENE.sales)} side="right" className="top-[366px] left-[380px]" tone="bg-[#1f9d4d]" icon={ShoppingBag} title={t('orderTitle')} detail={t('directDetail')} />
        </div>
      </div>
    </>
  );
}

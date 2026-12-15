'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Check, CheckCheck, Pause, Play, UserPlus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { PhoneFrame } from '@/components/ui/phone-frame';
import { cn } from '@/lib/utils';
import styles from './auth-scene.module.css';

/** How long each moment stays before the next one, in ms. The last one holds, then the story starts again. */
const STEPS = [1300, 1000, 1000, 1500, 1500, 1500, 6000] as const;
const LAST = STEPS.length - 1;

/** Something that arrives at its moment and leaves when the story starts again. */
function Arrives({ on, from = 'bottom', className, children }: { on: boolean; from?: 'bottom' | 'left' | 'right'; className?: string; children: ReactNode }) {
  return (
    <div className={cn(
      'transition-[opacity,translate,scale] duration-500 ease-(--motion-ease-out) motion-reduce:transition-none',
      on ? 'opacity-100' : cn('scale-95 opacity-0', from === 'bottom' ? 'translate-y-3' : from === 'left' ? '-translate-x-5' : 'translate-x-5'),
      className,
    )}>
      {children}
    </div>
  );
}

function Card({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-2xl bg-white py-2.5 pr-4 pl-2.5 text-[#1d1d1f] shadow-[0_10px_30px_-8px_rgb(80_35_5/0.28)] dark:bg-[#3a312b] dark:text-white">
      {icon}
      <span className="min-w-0 leading-tight">
        <span className="block text-[13px] font-semibold whitespace-nowrap">{title}</span>
        <span className="mt-0.5 block text-[12px] whitespace-nowrap text-black/60 dark:text-white/65">{detail}</span>
      </span>
    </div>
  );
}

/** The sample product on the offer. */
function ToteBag({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 110 130" className={className} fill="none">
      <path d="M36 50V30a19 19 0 0 1 38 0v20" stroke="#8a5a2b" strokeWidth="5" strokeLinecap="round" />
      <path d="M17 44h76l8 72a8 8 0 0 1-8 9H17a8 8 0 0 1-8-9z" fill="#ffe3c2" />
      <path d="M17 44h76l1.2 11H15.8z" fill="#f7cfa0" />
      <path d="M86 44h7l8 72a8 8 0 0 1-8 9h-5z" fill="#f2c08a" />
      <circle cx="36" cy="50" r="2.6" fill="#8a5a2b" /><circle cx="74" cy="50" r="2.6" fill="#8a5a2b" />
      <path d="M50 102V82m0 8c-8 0-11-5-11-11 8 0 11 5 11 11Zm0-4c0-7 4-11 12-11 0 7-4 11-12 11Z" stroke="#c2410c" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

const incoming = 'w-fit max-w-[88%] rounded-xl rounded-tl-sm bg-white text-[#111] shadow-sm dark:bg-[#202c33] dark:text-white';

/** A sale told in one chat, on the brand side of the sign-in page. Illustration only: sample names and prices. */
export function AuthScene() {
  const t = useTranslations('LoginPage.scene');
  const [step, setStep] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    // With reduced motion the finished chat simply shows.
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (still && step === LAST) return;
    const timer = window.setTimeout(() => setStep(still || step < LAST ? (still ? LAST : step + 1) : 0), still ? 0 : STEPS[step]);
    return () => window.clearTimeout(timer);
  }, [step, paused]);

  return (
    <>
      <button type="button" onClick={() => setPaused((value) => !value)} aria-label={paused ? t('play') : t('pause')}
        className="absolute top-10 right-6 flex size-9 items-center justify-center rounded-full bg-white text-[#3b1d08] shadow-sm outline-none hover:bg-white/80 focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:hidden dark:bg-[#3a312b] dark:text-[#ffe9d6] dark:hover:bg-[#463c35]">
        {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
      </button>
      <div className="relative mt-6 min-h-0 flex-1" data-paused={paused || undefined}>
        <div aria-hidden className="absolute inset-x-0 top-0 -bottom-16 flex flex-col items-center">
          <div className={cn('relative mt-auto h-[600px] w-[440px] shrink-0', styles.rise)}>
            {/* The logo's orbit: the channels travelling round one chat. */}
            <div className={styles.orbit}>
              <span className={styles.rider}><ChannelGlyph channel="whatsapp" className="size-11 shadow-md" /></span>
              <span className={cn(styles.rider, styles.second)}><ChannelGlyph channel="instagram" className="size-11 shadow-md" /></span>
              <span className={cn(styles.rider, styles.third)}><KhagaIcon className="size-12" /></span>
            </div>

            <div className="absolute inset-x-0 top-1 mx-auto h-full w-[290px]">
              <PhoneFrame who={t('business')} subtitle={t('online')} fill className="max-w-none" bodyClassName="gap-2 overflow-hidden">
                <div className={cn(incoming, 'w-[88%] p-1')}>
                  <div className="relative h-[104px] overflow-hidden rounded-lg bg-[#c2410c] px-3.5 py-2.5 text-white">
                    <p className="text-[12px] font-medium">{t('offerItem')}</p>
                    <p className="mt-0.5 w-min text-[27px] leading-none font-bold tracking-tight">{t('offerDeal')}</p>
                    <ToteBag className={cn('absolute -right-1 -bottom-3 h-[108px]', styles.sway)} />
                  </div>
                  <p className="px-1.5 pt-1.5 pb-1 text-[13px] leading-snug">{t('offer')}</p>
                </div>

                <Arrives on={step >= 1} className="ml-auto w-fit">
                  <p className="flex items-end gap-1.5 rounded-xl rounded-tr-sm bg-[#d9fdd3] px-2.5 py-1.5 text-[13px] text-[#111] dark:bg-[#005c4b] dark:text-white">
                    {t('question')}
                    <CheckCheck className="size-3.5 shrink-0 text-[#53bdeb]" />
                  </p>
                </Arrives>

                <div className="grid">
                  <Arrives on={step === 3} className="col-start-1 row-start-1">
                    <span className={cn(incoming, styles.typing, 'flex gap-1 px-3 py-2.5')}><i /><i /><i /></span>
                  </Arrives>
                  <Arrives on={step >= 4} className="col-start-1 row-start-1">
                    <div className={cn(incoming, 'overflow-hidden')}>
                      <p className="flex items-center gap-1 px-2.5 pt-1.5 text-[12px] font-medium text-[#a8480c] dark:text-[#f5a25d]"><KhagaIcon className="size-4" />Khaga AI</p>
                      <p className="px-2.5 pt-0.5 pb-1.5 text-[13px] leading-snug break-keep">{t('answer')}</p>
                      <p className="border-t border-black/10 py-1.5 text-center text-[13px] font-medium text-[#027eb5] dark:border-white/10 dark:text-[#53bdeb]">{t('pay')}</p>
                    </div>
                  </Arrives>
                </div>
              </PhoneFrame>
            </div>

            <Arrives on={step >= 2} from="right" className="absolute top-[112px] -right-2">
              <Card title={t('leadTitle')} detail={t('leadDetail')}
                icon={<span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#0071e3] text-white"><UserPlus className="size-[18px]" /></span>} />
            </Arrives>
            <Arrives on={step >= 5} from="right" className="absolute top-[344px] -right-2">
              <Card title={t('orderTitle')} detail={t('orderDetail')}
                icon={<span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#1f9d4d] text-white"><Check className="size-5" strokeWidth={3} /></span>} />
            </Arrives>
            <Arrives on={step >= 6} from="left" className="absolute top-[392px] -left-2 [@media(max-height:690px)]:hidden">
              <Card title={t('directTitle')} detail={t('directDetail')} icon={<ChannelGlyph channel="instagram" className="size-9" />} />
            </Arrives>
          </div>
        </div>
      </div>
    </>
  );
}

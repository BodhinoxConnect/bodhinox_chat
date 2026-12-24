'use client';

// The top of the Ads view: Khaga asks what to advertise. The answer, a ready idea or "More choices" opens the Ads
// agent view (ad-writer.tsx), which writes the ads.

import { useState, type FormEvent } from 'react';
import { ArrowUp } from 'lucide-react';
import { useTranslations } from 'next-intl';

import styles from '@/components/ai/alive/khaga-alive.module.css';
import { KhagaOrb } from '@/components/ai/alive/khaga-orb';
import { Button } from '@/components/ui/button';
import { AD_IDEAS, BLANK_MAX, CAPSULE, type AdAsk } from './ad-writer';

export function AdAskHero({ onAsk }: { onAsk: (ask: AdAsk) => void }) {
  const t = useTranslations('Ads.writer');
  const [about, setAbout] = useState('');
  const [typing, setTyping] = useState(false);
  /** One nod of Khaga per key typed. */
  const [beat, setBeat] = useState(0);
  const ask = (event: FormEvent) => {
    event.preventDefault();
    if (about.trim()) onAsk({ business: about.trim(), write: true });
  };
  return (
    <section data-support-area="ads.writer" data-testid="ad-ask" data-awake aria-labelledby="ad-ask-title" className={styles.stage}>
      <span aria-hidden className={styles.pool} style={{ top: 0, height: 300, width: 'min(1080px, 88%)' }} />
      <KhagaOrb className="mt-3 mb-4 w-32" beat={beat} state={typing && about ? 'listening' : 'idle'} react={null} />
      <h2 id="ad-ask-title" className="text-[24px] leading-tight font-semibold tracking-tight text-balance sm:text-[28px]">{t('title')}</h2>
      <form noValidate onSubmit={ask} className="mt-4 flex w-full max-w-2xl flex-col items-center gap-3">
        <div className={styles.ask}>
          <input value={about} maxLength={BLANK_MAX.business} aria-label={t('labels.business')} placeholder={t('ask')} aria-describedby="ad-ask-hint"
            onFocus={() => setTyping(true)} onBlur={() => setTyping(false)}
            onChange={(e) => { setAbout(e.target.value); setBeat((n) => n + 1); }}
            className="h-13 w-full rounded-full bg-muted ps-5 pe-14 text-base text-foreground outline-none placeholder:text-muted-foreground" />
          <Button type="submit" size="icon" aria-label={t('write')} title={t('write')} disabled={!about.trim()}
            className="absolute end-1.5 top-1.5 z-10 size-10 min-w-10 data-disabled:pointer-events-none data-disabled:opacity-50 pointer-coarse:min-h-10 pointer-coarse:min-w-10">
            <ArrowUp aria-hidden />
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {AD_IDEAS.map((id) => (
            <Button key={id} type="button" variant="outline" size="sm" className={CAPSULE}
              onClick={() => onAsk({ business: about.trim(), offer: t(`ideas.${id}.text`) })}>
              {t(`ideas.${id}.label`)}
            </Button>
          ))}
          <Button type="button" variant="ghost" size="sm" className={CAPSULE} onClick={() => onAsk({ business: about.trim() })}>{t('moreChoices')}</Button>
        </div>
        <p id="ad-ask-hint" className="text-footnote text-muted-foreground">{t('subtitle')}</p>
      </form>
    </section>
  );
}

'use client';

// The Ads agent view (admins who can add ads). Khaga's sentence has blanks to fill (what for, the offer, the people,
// for website ads the address), with the product, kind of ad, tone and picture shape under it. Khaga then writes
// three ads (POST /api/meta-ads/ai, one AI message per press), shown as cards (ad-card.tsx) beside the sentence, the
// newest first; they stay until the page is left. Nothing is made at Meta here: "Run ad" on a card opens Add ad
// filled in, where it is checked and published. The website is not read by the AI, it only becomes the ad's link.

import { useEffect, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from 'react';
import { ShoppingBag } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';

import styles from '@/components/ai/alive/khaga-alive.module.css';
import { KhagaOrb } from '@/components/ai/alive/khaga-orb';
import { fetchProducts, type ProductPublic } from '@/components/commerce/catalog/catalog-api';
import { ProductPicker, productPrice } from '@/components/commerce/catalog/product-picker';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/ui/option-select';
import type { AdImageShape, AdTone } from '@/lib/ai/ad-creative';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { AdCard, type WrittenAd } from './ad-card';
import type { UploadedImage } from './ad-image';

const KINDS = ['whatsapp', 'instagram_direct', 'messenger', 'lead_form', 'website'] as const;
export type WriterKind = (typeof KINDS)[number];
// The route's AD_TONES and AD_IMAGE_SHAPES; their module is server code, so only the types are shared.
const TONES: readonly AdTone[] = ['direct', 'warm', 'urgent'];
const SHAPES: readonly AdImageShape[] = ['square', 'portrait', 'tall'];
export const AD_IDEAS = ['festival', 'newProduct', 'freeDelivery', 'visit'] as const;
/** A small capsule under the field. */
export const CAPSULE = 'rounded-full pointer-coarse:min-h-11';
type Blank = 'business' | 'offer' | 'people' | 'website';
/** Together with the labels these stay under the route's 1,000 characters. */
export const BLANK_MAX: Record<Blank, number> = { business: 300, offer: 300, people: 200, website: 2000 };

/** What Add ad starts from. */
export interface AdStart {
  kind: WriterKind; about: string; /** Who should see it, in the shop's own words. */ people: string; primaryText: string; headline: string; description: string; linkUrl: string;
  /** In whole currency, as typed; '' when there is no amount yet. */
  budget: string;
  /** The picture is in this ad account's library. */
  image: UploadedImage | null; adAccountId: string;
}
/** What the Ads view hands over; with `write` Khaga starts at once. */
export interface AdAsk { business: string; offer?: string; write?: boolean }
export interface AdWriterHandle { ask: (ask: AdAsk) => void }
/** The form's blanks for what the Ads view asked. A question to write at once starts clean: the last ad's offer, people and website are not part of it. */
export const askedValues = (values: Record<Blank, string>, { business, offer, write }: AdAsk): Record<Blank, string> => (write
  ? { business, offer: offer ?? '', people: '', website: '' }
  : { ...values, business: business || values.business, offer: offer ?? values.offer });
interface Round { id: number; kind: WriterKind; about: string; people: string; linkUrl: string; shape: AdImageShape; ads: WrittenAd[] }

export function AdWriter({ ref, shown, adAccountId, accountName, currency, pageName, onRun }: {
  ref?: Ref<AdWriterHandle>;
  /** Its view is open; it stays mounted otherwise so the ads are still there on return. */
  shown: boolean;
  adAccountId: string;
  /** Said under the form when there is more than one ad account: pictures and ads belong to one. */
  accountName: string | null;
  currency: string | null;
  pageName: string | null;
  onRun: (start: AdStart) => void;
}) {
  const t = useTranslations('Ads.writer');
  const tc = useTranslations('Ads.create');
  const ta = useTranslations('AiStudio.alive');
  const locale = useLocale();
  const [typing, setTyping] = useState(false);
  /** One nod of Khaga per key typed. */
  const [beat, setBeat] = useState(0);
  const first = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<WriterKind>('whatsapp');
  const [tone, setTone] = useState<AdTone>('direct');
  const [shape, setShape] = useState<AdImageShape>('square');
  const [hasProducts, setHasProducts] = useState(false);
  const [picking, setPicking] = useState(false);
  const pickButton = useRef<HTMLButtonElement>(null);
  const [values, setValues] = useState<Record<Blank, string>>({ business: '', offer: '', people: '', website: '' });
  const [busy, setBusy] = useState(false);
  /** Asked from the Ads view while Khaga was still writing: written next. */
  const [queued, setQueued] = useState<Record<Blank, string> | null>(null);
  const [rounds, setRounds] = useState<Round[]>([]);
  /** The workspace's AI said it makes no pictures: the cards stop offering it. */
  const [noPictures, setNoPictures] = useState(false);

  // No products, or no right to read them: no button.
  useEffect(() => {
    let cancelled = false;
    fetchProducts({ limit: 1 })
      .then((page) => { if (!cancelled) setHasProducts(page.total > 0); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const write = async (from: Record<Blank, string>) => {
    const about = from.business.trim();
    if (!about || busy) return;
    const brief = [about, ...(['offer', 'people'] as const).filter((k) => from[k].trim()).map((k) => `${t(`labels.${k}`)}: ${from[k].trim()}`)].join('\n');
    // Typed without https://, it still becomes a link.
    const site = kind === 'website' ? from.website.trim() : '';
    const linkUrl = !site || /^https?:\/\//i.test(site) ? site : `https://${site}`;
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/ai', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'copy', kind, brief, tone }),
      });
      const body = (await res.json().catch(() => ({}))) as { variants?: (Omit<WrittenAd, 'description'> & { description: string | null })[]; error?: string };
      if (!res.ok || !body.variants) throw new Error(body.error ?? 'generic');
      const ads = body.variants.map((v) => ({ ...v, description: v.description ?? '' }));
      setRounds((list) => [{ id: list.length + 1, kind, about, people: from.people.trim(), linkUrl, shape, ads }, ...list]);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      toast.error(tc(`ai.errors.${tc.has(`ai.errors.${code}`) ? code : 'generic'}`));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (busy || !queued) return;
    setQueued(null);
    void write(queued);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `write` is new on every render
  }, [busy, queued]);

  useImperativeHandle(ref, () => ({
    ask: (ask) => {
      const next = askedValues(values, ask);
      setValues(next);
      if (ask.write) setQueued(next);
      // Once the view is on screen.
      requestAnimationFrame(() => first.current?.focus());
    },
  }));

  const pick = (product: ProductPublic) => {
    const price = productPrice(product, locale);
    setValues((v) => ({ ...v, business: product.name.slice(0, BLANK_MAX.business), offer: v.offer.trim() ? v.offer : price ?? '' }));
    setPicking(false);
    pickButton.current?.focus();
  };

  /** A blank in the sentence, as wide as what is in it. */
  const blank = (key: Blank) => (
    <input key={key} ref={key === 'business' ? first : undefined} type={key === 'website' ? 'url' : 'text'} value={values[key]} maxLength={BLANK_MAX[key]}
      aria-label={t(`labels.${key}`)} placeholder={t(`blanks.${key}`)} required={key === 'business'}
      onFocus={() => setTyping(true)} onBlur={() => setTyping(false)}
      onChange={(e) => { setValues((v) => ({ ...v, [key]: e.target.value })); setBeat((n) => n + 1); }}
      className="mx-0.5 inline-block h-9 max-w-full min-w-24 rounded-lg bg-primary/8 px-2.5 text-start text-base font-medium text-foreground field-sizing-content outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11 dark:bg-primary/15" />
  );

  const split = rounds.length > 0;
  return (
    <section data-support-area="ads.writer" data-testid="ad-writer" aria-labelledby="ad-writer-title"
      className={cn(split && 'grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(320px,380px)_minmax(0,1fr)] lg:gap-8')}>
      {/* The stage sets its own position, so what stays in view is the box round it. */}
      <div className={cn(split && 'lg:sticky lg:top-6')}>
      <div data-awake className={styles.stage}>
        <span aria-hidden className={styles.pool} style={{ top: 0, height: 300, width: split ? '100%' : 'min(1080px, 88%)' }} />
        {shown && (
          <KhagaOrb className={cn('mb-4', split ? 'w-24' : 'mt-3 w-32')} beat={beat}
            state={busy ? 'thinking' : typing && values.business ? 'listening' : 'idle'} react={null} />
        )}
        <h2 id="ad-writer-title" className={cn('leading-tight font-semibold tracking-tight text-balance', split ? 'text-[20px]' : 'text-[24px] sm:text-[28px]')}>{t('title')}</h2>
        <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void write(values); }} className="mt-5 w-full max-w-2xl">
          <div className="rounded-group border border-separator bg-card text-start shadow-sm">
            <p className="px-5 pt-5 pb-4 text-base leading-[2.75] text-foreground">
              {t.rich(kind === 'website' ? 'sentenceWebsite' : 'sentence', {
                business: () => blank('business'), offer: () => blank('offer'), people: () => blank('people'), website: () => blank('website'),
              })}
            </p>
            {picking && (
              // Enter in the picker's search box must not send the form (that would spend an AI message).
              <div className="border-t border-separator px-4 py-3" onKeyDown={(e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); }}>
                <ProductPicker selected={[]} keyOf={(p) => p.id} onToggle={pick} />
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 border-t border-separator px-4 py-3">
              {hasProducts && (
                <Button ref={pickButton} type="button" variant="ghost" size="icon" aria-label={t('chooseProduct')} title={t('chooseProduct')}
                  className="size-9 text-muted-foreground pointer-coarse:size-11" aria-expanded={picking} onClick={() => setPicking(!picking)}>
                  <ShoppingBag aria-hidden />
                </Button>
              )}
              <OptionSelect fit aria-label={tc('goal')} value={kind} onValueChange={(v) => setKind(v as WriterKind)}
                options={KINDS.map((k) => ({ value: k, label: tc(`kinds.${k}.title`) }))} />
              <OptionSelect fit aria-label={tc('ai.tone')} value={tone} onValueChange={(v) => setTone(v as AdTone)}
                options={TONES.map((k) => ({ value: k, label: tc(`ai.tones.${k}`) }))} />
              <OptionSelect fit aria-label={tc('ai.shape')} value={shape} onValueChange={(v) => setShape(v as AdImageShape)}
                options={SHAPES.map((k) => ({ value: k, label: tc(`ai.shapes.${k}`) }))} />
              {/* Keeps the keyboard's place while Khaga writes. */}
              <Button type="submit" className="ms-auto" data-ai={busy ? 'busy' : ''} focusableWhenDisabled={busy} disabled={!values.business.trim() || busy}>
                <AiSparkles className="size-4" /> {t('write')}
              </Button>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {AD_IDEAS.map((id) => (
              <Button key={id} type="button" variant="outline" size="sm" className={CAPSULE}
                onClick={() => { setValues((v) => ({ ...v, offer: t(`ideas.${id}.text`) })); if (!values.business.trim()) first.current?.focus(); }}>
                {t(`ideas.${id}.label`)}
              </Button>
            ))}
          </div>
          <p className="mt-3 text-center text-footnote text-muted-foreground">{t(split ? 'checkFacts' : 'subtitle')}{accountName && ` ${t('inAccount', { account: accountName })}`}</p>
        </form>
      </div>
      </div>
      <div aria-live="polite" className="sr-only">{busy ? ta('thinking') : split ? t('ready', { about: rounds[0].about }) : ''}</div>
      {split && (
        <div className="min-w-0 space-y-8">
          {rounds.map((round) => (
            <section key={round.id} aria-labelledby={`ad-round-${round.id}`} className="space-y-3">
              <h3 id={`ad-round-${round.id}`} className="text-[15px] font-semibold wrap-break-word text-foreground">
                {round.about} <span className="font-normal text-muted-foreground">· {tc(`kinds.${round.kind}.title`)}</span>
              </h3>
              <ul className="grid items-start gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                {round.ads.map((ad, i) => (
                  <AdCard key={i} ad={ad} kind={round.kind} about={round.about} shape={round.shape} pageName={pageName} adAccountId={adAccountId}
                    currency={currency} canMakePicture={!noPictures} onNoPictures={() => setNoPictures(true)}
                    onRun={(made) => onRun({ ...made, kind: round.kind, about: round.about, people: round.people, linkUrl: round.linkUrl })} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

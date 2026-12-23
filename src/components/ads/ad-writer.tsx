'use client';

// "Ready-made ads" on the Ads tab (admins who can add ads), in the look of AI > Agents (khaga-stage.tsx): Khaga
// asks what the ad is about in one field; the offer, the people and the kind of ad appear once that field is used.
// Khaga then writes three versions of the ad (POST /api/meta-ads/ai, one AI message per press). Nothing is made at
// Meta here: "Use this" opens Add ad with the text filled in. The website is not read by the AI,
// it only becomes the ad's link. Ready ideas fill the offer; "Choose a product" (only with a
// catalogue the user can read) fills what the ad is for, and the price as the offer if it is empty.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';

import styles from '@/components/ai/alive/khaga-alive.module.css';
import { KhagaOrb } from '@/components/ai/alive/khaga-orb';
import { fetchProducts, type ProductPublic } from '@/components/commerce/catalog/catalog-api';
import { ProductPicker, productPrice } from '@/components/commerce/catalog/product-picker';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/ui/option-select';
import type { AdTone } from '@/lib/ai/ad-creative';
import { authFetch } from '@/lib/auth/client';

const KINDS = ['whatsapp', 'instagram_direct', 'messenger', 'lead_form', 'website'] as const;
type WriterKind = (typeof KINDS)[number];
// The route's AD_TONES; its module is server code, so only the type is shared.
const TONES: readonly AdTone[] = ['direct', 'warm', 'urgent'];
const IDEAS = ['festival', 'newProduct', 'freeDelivery', 'visit'] as const;
/** A small capsule under the field. */
const CAPSULE = 'rounded-full pointer-coarse:min-h-11';
type Blank = 'business' | 'offer' | 'people' | 'website';
/** Together with the labels these stay under the route's 1,000 characters. */
const MAX: Record<Blank, number> = { business: 300, offer: 300, people: 200, website: 2000 };

/** What Add ad starts from. */
export interface AdStart { kind: WriterKind; about: string; primaryText: string; headline: string; description: string; linkUrl: string }
interface Version { primaryText: string; headline: string; description: string | null }

export function AdWriter({ onUse }: { onUse: (start: AdStart) => void }) {
  const t = useTranslations('Ads.writer');
  const tc = useTranslations('Ads.create');
  const ta = useTranslations('AiStudio.alive');
  const locale = useLocale();
  /** The rest of the questions, from the first use of the field on. */
  const [open, setOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  /** One nod of Khaga per key typed. */
  const [beat, setBeat] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<WriterKind>('whatsapp');
  const [tone, setTone] = useState<AdTone>('direct');
  const [hasProducts, setHasProducts] = useState(false);
  const [picking, setPicking] = useState(false);
  const pickButton = useRef<HTMLButtonElement>(null);
  const [values, setValues] = useState<Record<Blank, string>>({ business: '', offer: '', people: '', website: '' });
  const [busy, setBusy] = useState(false);
  /** The versions, with the ad type and subject they were written for. */
  const [result, setResult] = useState<{ kind: WriterKind; about: string; versions: Version[] } | null>(null);

  const fill = (key: Blank, value: string) => { setValues((v) => ({ ...v, [key]: value })); setBeat((n) => n + 1); };

  const detail = (key: Exclude<Blank, 'business'>) => (
    <label key={key} className="min-w-0 flex-1 basis-56 text-start">
      <span className="mb-1 block ps-4 text-footnote font-medium text-muted-foreground">{t(`labels.${key}`)}</span>
      <input type={key === 'website' ? 'url' : 'text'} placeholder={t(`hints.${key}`)} value={values[key]} maxLength={MAX[key]}
        onChange={(e) => fill(key, e.target.value)}
        className="h-11 w-full rounded-full bg-muted px-4 text-base text-foreground outline-none transition-shadow duration-150 placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50" />
    </label>
  );

  // No products, or no right to read them: no button.
  useEffect(() => {
    let cancelled = false;
    fetchProducts({ limit: 1 })
      .then((page) => { if (!cancelled) setHasProducts(page.total > 0); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const pick = (product: ProductPublic) => {
    const price = productPrice(product, locale);
    setValues((v) => ({ ...v, business: product.name.slice(0, MAX.business), offer: v.offer.trim() ? v.offer : price ?? '' }));
    setPicking(false);
    setOpen(true);
    pickButton.current?.focus();
  };

  // Typed without https://, it still becomes a link.
  const site = values.website.trim();
  const linkUrl = !site || /^https?:\/\//i.test(site) ? site : `https://${site}`;

  const write = async (event: FormEvent) => {
    event.preventDefault();
    const about = values.business.trim();
    if (!about || busy) return;
    const brief = [about, ...(['offer', 'people'] as const).filter((k) => values[k].trim()).map((k) => `${t(`labels.${k}`)}: ${values[k].trim()}`)].join('\n');
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/ai', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'copy', kind, brief, tone }),
      });
      const body = (await res.json().catch(() => ({}))) as { variants?: Version[]; error?: string };
      if (!res.ok || !body.variants) throw new Error(body.error ?? 'generic');
      setResult({ kind, about, versions: body.variants });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      toast.error(tc(`ai.errors.${tc.has(`ai.errors.${code}`) ? code : 'generic'}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-support-area="ads.writer" data-testid="ad-writer" data-awake aria-labelledby="ad-writer-title" className={styles.stage}>
      <span aria-hidden className={styles.pool} style={{ top: 0, height: 300, width: 'min(1080px, 88%)' }} />
      <KhagaOrb className="mt-3 mb-4 w-32" beat={beat}
        state={busy ? 'thinking' : typing && values.business ? 'listening' : 'idle'} react={result && !busy ? 'answered' : null} />
      <h2 id="ad-writer-title" className="text-[24px] leading-tight font-semibold tracking-tight text-balance sm:text-[28px]">{t('title')}</h2>
      <form noValidate onSubmit={(e) => void write(e)} className="mt-4 flex w-full max-w-2xl flex-col items-center gap-3">
        <div className={styles.ask}>
          <input ref={field} value={values.business} maxLength={MAX.business} aria-label={t('labels.business')} placeholder={t('ask')} aria-describedby="ad-writer-hint"
            onFocus={() => { setTyping(true); setOpen(true); }} onBlur={() => setTyping(false)}
            onChange={(e) => fill('business', e.target.value)}
            className="h-13 w-full rounded-full bg-muted ps-5 pe-14 text-base text-foreground outline-none placeholder:text-muted-foreground" />
          {/* Keeps the keyboard's place while Khaga writes. */}
          <Button type="submit" size="icon" aria-label={result ? tc('ai.again') : t('write')} title={result ? tc('ai.again') : t('write')}
            className="absolute end-1.5 top-1.5 z-10 size-10 min-w-10 data-disabled:pointer-events-none data-disabled:opacity-50 pointer-coarse:min-h-10 pointer-coarse:min-w-10"
            focusableWhenDisabled={busy} disabled={!values.business.trim() || busy}>
            <ArrowUp aria-hidden />
          </Button>
        </div>
        {open && (
          <div className="flex w-full max-w-[540px] flex-col gap-3">
            <div className="flex flex-wrap gap-3">
              {detail('offer')}
              {detail('people')}
              {kind === 'website' && detail('website')}
            </div>
            {/* What to write and how. */}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <OptionSelect fit aria-label={tc('goal')} value={kind} onValueChange={(v) => setKind(v as WriterKind)}
                options={KINDS.map((k) => ({ value: k, label: tc(`kinds.${k}.title`) }))} />
              <OptionSelect fit aria-label={tc('ai.tone')} value={tone} onValueChange={(v) => setTone(v as AdTone)}
                options={TONES.map((k) => ({ value: k, label: tc(`ai.tones.${k}`) }))} />
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!result && IDEAS.map((id) => (
            <Button key={id} type="button" variant="outline" size="sm" className={CAPSULE}
              onClick={() => { fill('offer', t(`ideas.${id}.text`)); setOpen(true); if (!values.business.trim()) field.current?.focus(); }}>
              {t(`ideas.${id}.label`)}
            </Button>
          ))}
          {hasProducts && (
            <Button ref={pickButton} type="button" variant="ghost" size="sm" className={CAPSULE} aria-expanded={picking}
              onClick={() => setPicking(!picking)}>
              {t('chooseProduct')}
            </Button>
          )}
        </div>
        {picking && (
          // Enter in the picker's search box must not send the form (that would spend an AI message).
          <div className="w-full max-w-md text-start" onKeyDown={(e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); }}>
            <ProductPicker selected={[]} keyOf={(p) => p.id} onToggle={pick} />
          </div>
        )}
        <p id="ad-writer-hint" className="text-footnote text-muted-foreground">{t('subtitle')}</p>
      </form>
      <div aria-live="polite" className="w-full text-start">
        {busy && <p className="sr-only">{ta('thinking')}</p>}
        {result && (
          <div className="mt-5 space-y-3">
            <ul className="grid gap-3 lg:grid-cols-3">
              {result.versions.map((v, i) => (
                <li key={i} className="flex flex-col rounded-xl border border-separator bg-card p-4 text-sm">
                  <p id={`ad-version-${i}`} className="font-semibold text-foreground">{v.headline}</p>
                  <p className="mt-1 mb-3 flex-1 whitespace-pre-line text-muted-foreground">{v.primaryText}</p>
                  <Button type="button" variant="outline" className="self-start" aria-describedby={`ad-version-${i}`}
                    onClick={() => onUse({ kind: result.kind, about: result.about, primaryText: v.primaryText, headline: v.headline, description: v.description ?? '', linkUrl })}>
                    {tc('ai.use')}
                  </Button>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">{tc('ai.copyHelp')}</p>
          </div>
        )}
      </div>
    </section>
  );
}

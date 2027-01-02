'use client';

// One ad Khaga wrote, as people will see it: the Page, the text, the picture, headline and button. The picture is
// made by the workspace's AI (one AI message, only when asked), chosen from the device, or the photo of the product; all go to the ad account's
// image library. "Quick edits" turns the words into fields. "Run ad" hands everything to Add ad, which asks for
// what is missing and publishes; nothing is spent from here.

import { useEffect, useId, useRef, useState } from 'react';
import { ImageIcon, Loader2, Minus, Plus, ShoppingBag, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { AdImageShape } from '@/lib/ai/ad-creative';
import { isTypedAmount, stepMoneyInput } from '@/lib/format/money-input';
import { cn } from '@/lib/utils';
import { isAdPicture, makeAdImage, productAdImage, safePictureUrl, uploadAdImage, type UploadedImage } from './ad-image';
import type { AdStart, WriterKind } from './ad-writer';
import { useHeldPictures } from './picture-holds';

export interface WrittenAd { primaryText: string; headline: string; description: string }

const ASPECT: Record<AdImageShape, string> = { square: 'aspect-square', portrait: 'aspect-3/4', tall: 'aspect-9/16' };
/** One press of − or +: a sensible daily amount in a currency of small units, a smaller one elsewhere. */
export const budgetStep = (currency: string | null) => (currency && ['INR', 'JPY', 'KRW', 'PKR', 'BDT', 'LKR', 'NPR', 'PHP'].includes(currency) ? 100 : 5);

export function AdCard({ ad, kind, about, shape, pageName, adAccountId, currency, photoOf, canMakePicture, onNoPictures, onRun }: {
  ad: WrittenAd; kind: WriterKind; about: string; shape: AdImageShape; pageName: string | null; adAccountId: string; currency: string | null;
  /** The kept ad whose product has a photo of its own. */
  photoOf?: string | null;
  canMakePicture: boolean;
  onNoPictures: () => void;
  onRun: (made: Pick<AdStart, 'primaryText' | 'headline' | 'description' | 'budget' | 'image' | 'adAccountId'>) => void;
}) {
  const t = useTranslations('Ads.writer');
  const tc = useTranslations('Ads.create');
  const tp = useTranslations('Ads.preview');
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [words, setWords] = useState(ad);
  const [budget, setBudget] = useState('');
  /** With the ad account it was sent to: another account cannot use it. */
  const [picture, setPicture] = useState<{ account: string; image: UploadedImage } | null>(null);
  useHeldPictures([picture?.image]);
  const [busy, setBusy] = useState<'make' | 'upload' | 'photo' | null>(null);
  const [editing, setEditing] = useState(false);
  const [all, setAll] = useState(false);
  const image = picture?.account === adAccountId ? picture.image : null;
  const name = pageName ?? tp('yourPage');
  const step = budgetStep(currency);
  // Only a real amount goes on.
  const hasBudget = isTypedAmount(budget, currency);
  const pressBudget = (by: number) => setBudget(stepMoneyInput(budget, by, currency));
  const cta = kind === 'whatsapp' ? tp('ctaWhatsapp') : kind === 'lead_form' ? tc('ctas.SIGN_UP') : kind === 'website' ? tc('ctas.LEARN_MORE') : tp('ctaMessage');
  // A longer text is cut at four lines until it is opened.
  const text = useRef<HTMLParagraphElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = text.current;
    if (el && !all) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [words.primaryText, editing, all]);

  const get = async (how: 'make' | 'upload' | 'photo', from: () => Promise<UploadedImage>) => {
    const account = adAccountId;
    setBusy(how);
    try {
      setPicture({ account, image: await from() });
      // The button that was pressed is gone.
      requestAnimationFrame(() => change.current?.focus());
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      if (code === 'image_not_supported') onNoPictures();
      const base = how === 'make' ? 'ai.errors' : 'errors';
      toast.error(tc(`${base}.${tc.has(`${base}.${code}`) ? code : 'generic'}`));
    } finally {
      setBusy(null);
    }
  };
  const field = (key: keyof WrittenAd) => ({
    id: `${id}-${key}`, value: words[key],
    onChange: (e: { target: { value: string } }) => setWords((w) => ({ ...w, [key]: e.target.value })),
  });

  return (
    <li data-testid="ad-card" className="flex min-w-0 flex-col overflow-hidden rounded-group border border-separator bg-card text-start shadow-sm">
      <div className="flex items-center gap-2.5 px-4 pt-4 pb-3">
        <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-sm font-semibold text-muted-foreground">{name.slice(0, 1).toUpperCase()}</span>
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-[15px] font-semibold text-foreground">{name}</span>
          <span className="block text-xs text-muted-foreground">{tp('sponsored')}</span>
        </span>
      </div>
      {editing ? (
        <div className="space-y-3 px-4 pb-4">
          <div className="space-y-1"><Label htmlFor={`${id}-primaryText`}>{tc('primaryText')}</Label><Textarea rows={5} maxLength={2000} {...field('primaryText')} /></div>
          <div className="space-y-1"><Label htmlFor={`${id}-headline`}>{tc('headline')}</Label><Input maxLength={255} {...field('headline')} /></div>
          {kind !== 'instagram_direct' && (
            <div className="space-y-1"><Label htmlFor={`${id}-description`}>{tc('descriptionField')}</Label><Input maxLength={255} {...field('description')} /></div>
          )}
        </div>
      ) : (
        <div className="px-4 pb-3 text-[15px] text-foreground">
          <p ref={text} className={cn('whitespace-pre-line wrap-break-word', !all && 'line-clamp-4')}>{words.primaryText}</p>
          {(cut || all) && (
            <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
              className="mt-0.5 rounded-sm text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
              {t(all ? 'seeLess' : 'seeMore')}
            </button>
          )}
        </div>
      )}
      <div className={cn('relative w-full overflow-hidden bg-muted', image ? ASPECT[shape] : 'aspect-4/3')}>
        {image ? (
          // The picture just made or chosen (a blob: address).
          // eslint-disable-next-line @next/next/no-img-element
          <img src={safePictureUrl(image.preview)} alt="" className="size-full object-cover" />
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-2 p-4">
            <ImageIcon aria-hidden className="mb-1 size-7 text-muted-foreground" />
            {photoOf && (
              <Button type="button" variant="outline" size="sm" className="h-auto min-h-8 max-w-full py-1 whitespace-normal" disabled={busy !== null} onClick={() => void get('photo', () => productAdImage(adAccountId, photoOf))}>
                {busy === 'photo' ? <Loader2 className="size-3.5 animate-spin" /> : <ShoppingBag className="size-3.5" aria-hidden />} {t('productPhoto')}
              </Button>
            )}
            {canMakePicture && (
              <Button type="button" variant="outline" size="sm" data-ai={busy === 'make' ? 'busy' : ''} disabled={busy !== null}
                onClick={() => void get('make', () => makeAdImage(adAccountId, `${about}. ${words.headline}`.slice(0, 1000), shape))}>
                <AiSparkles className="size-3.5" /> {t('makePicture')}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => file.current?.click()}>
              {busy === 'upload' ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" aria-hidden />} {t('choosePicture')}
            </Button>
          </div>
        )}
        {image && (
          <Button ref={change} type="button" variant="outline" size="sm" className="absolute end-3 bottom-3 bg-card" disabled={busy !== null} onClick={() => setPicture(null)}>{t('changePicture')}</Button>
        )}
        <input ref={file} type="file" accept="image/jpeg,image/png" className="hidden" tabIndex={-1} aria-hidden onChange={(e) => {
          const chosen = e.target.files?.[0];
          e.target.value = '';
          if (!chosen) return;
          if (!isAdPicture(chosen)) { toast.error(tc('imageRules')); return; }
          void get('upload', () => uploadAdImage(adAccountId, chosen));
        }} />
      </div>
      {!editing && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-muted/60 px-4 py-3">
          <span className="min-w-0 flex-1 basis-32">
            <span className="block text-[15px] font-semibold wrap-break-word text-foreground">{words.headline}</span>
            {kind !== 'instagram_direct' && words.description && <span className="block text-[13px] wrap-break-word text-muted-foreground">{words.description}</span>}
          </span>
          <span className="shrink-0 rounded-md border border-separator bg-card px-2.5 py-1 text-xs font-semibold text-foreground">{cta}</span>
        </div>
      )}
      <div className="mt-auto space-y-3 border-t border-separator p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={`${id}-budget`} className="text-[13px] text-muted-foreground">{t('budget', { currency: currency ?? '' })}</Label>
          <div className="flex items-center gap-1">
            <Button type="button" variant="ghost" size="icon" className="size-8 pointer-coarse:size-11" aria-label={t('less')} disabled={!hasBudget} onClick={() => pressBudget(-step)}><Minus aria-hidden /></Button>
            <Input id={`${id}-budget`} inputMode="decimal" value={budget} maxLength={12} placeholder="0" className="h-8 w-20 text-center tabular-nums"
              onChange={(e) => setBudget(e.target.value.replace(/[^\d.,]/g, ''))} />
            <Button type="button" variant="ghost" size="icon" className="size-8 pointer-coarse:size-11" aria-label={t('more')} onClick={() => pressBudget(step)}><Plus aria-hidden /></Button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" onClick={() => setEditing(!editing)}>{t(editing ? 'editDone' : 'edit')}</Button>
          <Button type="button" disabled={!words.primaryText.trim() || busy !== null} onClick={() => onRun({ ...words, budget: hasBudget ? budget : '', image, adAccountId })}>{t('run')}</Button>
        </div>
      </div>
    </li>
  );
}

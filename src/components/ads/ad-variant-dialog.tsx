'use client';

// "A/B variant": a second ad, with its own image and text, in the ad set of an
// ad already created from Bodhinox. Meta shares the ad set's budget between
// the two and favours the one that performs better.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import type { AdDraftDto, AdDraftSetup } from '@/lib/meta-ads/create';
import { safePictureUrl } from './ad-image';
import { useHeldPictures } from './picture-holds';

export function AdVariantDialog({ source, onClose, onCreated, replace = false }: {
  source: AdDraftDto;
  /** An edit of the running ad: the new version replaces it (the old one is paused once the new one exists). */
  replace?: boolean;
  onClose: () => void;
  onCreated: (draft: AdDraftDto) => void;
}) {
  const t = useTranslations('Ads.variant');
  const tAds = useTranslations('Ads');
  const [name, setName] = useState(`${source.name} · ${replace ? 'v2' : 'B'}`.slice(0, 200));
  const [primaryText, setPrimaryText] = useState('');
  const [headline, setHeadline] = useState('');
  // Not a field here: an edit keeps the running ad's own.
  const [description, setDescription] = useState<string | null>(null);
  const [image, setImage] = useState<{ hash: string; url: string | null; preview: string } | null>(null);
  useHeldPictures([image]);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(replace);
  const [readFailed, setReadFailed] = useState(false);

  // An edit starts from what the ad says now.
  const read = useCallback(async () => {
    setReading(true);
    setReadFailed(false);
    try {
      const res = await authFetch(`/api/meta-ads/drafts?setup=${encodeURIComponent(source.id)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const { setup } = (await res.json()) as { setup: AdDraftSetup };
      setPrimaryText(setup.primaryText);
      setHeadline(setup.headline ?? '');
      setDescription(setup.description);
      if (setup.image) setImage({ ...setup.image, preview: setup.image.url });
    } catch {
      setReadFailed(true);
    } finally {
      setReading(false);
    }
  }, [source.id]);
  useEffect(() => { if (replace) void read(); }, [replace, read]);

  const upload = async (file: File) => {
    if (!/^image\/(jpeg|png)$/.test(file.type) || file.size > 8 * 1024 * 1024) { toast.error(t('imageRules')); return; }
    setUploading(true);
    try {
      const form = new FormData();
      form.set('file', file);
      form.set('adAccountId', source.adAccountId);
      const res = await authFetch('/api/meta-ads/images', { method: 'POST', body: form });
      const body = (await res.json().catch(() => ({}))) as { hash?: string; url?: string | null };
      if (!res.ok || !body.hash) throw new Error();
      setImage({ hash: body.hash, url: body.url ?? null, preview: URL.createObjectURL(file) });
    } catch {
      toast.error(t('failed'));
    } finally {
      setUploading(false);
    }
  };

  const submit = async () => {
    if (!image || !primaryText.trim()) return;
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/drafts', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'variant', sourceId: source.id, name: name.trim() || null, primaryText: primaryText.trim(),
          headline: headline.trim() || null, description, imageHash: image.hash, imageUrl: image.url, replace,
        }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error);
      toast.success(t('created'));
      onCreated(((await res.json()) as { draft: AdDraftDto }).draft);
    } catch (error) {
      toast.error(error instanceof Error && (error.message === 'currency_not_supported' || error.message === 'limit_needed') ? tAds(`create.errors.${error.message}`) : t('failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <SheetContent side="right" size="lg" className="gap-0 p-0" data-testid="ad-variant-dialog">
        <SheetHeader className="border-b border-border/50 pe-12">
          <SheetTitle>{t(replace ? 'editTitle' : 'title')}</SheetTitle>
          <SheetDescription>{t(replace ? 'editDescription' : 'description', { name: source.name })}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {readFailed && <InlineError className="py-4" message={tAds('loadFailed')} onRetry={() => void read()} />}
        {/* Nothing can be typed until the ad's own words are in, or have failed to come. */}
        <fieldset disabled={reading} aria-busy={reading} className="contents">
        <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="variant-name">{t('name')}</Label>
              <Input id="variant-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="variant-text">{t('primaryText')}</Label>
              <Textarea id="variant-text" rows={4} maxLength={2000} value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="variant-headline">{t('headline')}</Label>
              <Input id="variant-headline" maxLength={255} value={headline} onChange={(e) => setHeadline(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t('image')}</Label>
            <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
              aria-label={image ? t('replaceImage') : t('uploadImage')}
              className="flex aspect-square w-full items-center justify-center overflow-hidden rounded-xl border border-dashed border-border bg-muted/40 text-muted-foreground hover:bg-muted">
              {uploading || reading ? <Loader2 className="size-5 animate-spin" />
                // A local preview of the chosen file (blob: URL).
                // eslint-disable-next-line @next/next/no-img-element
                : image ? <img src={safePictureUrl(image.preview)} alt="" className="size-full object-cover" />
                : <span className="flex flex-col items-center gap-1 text-xs"><ImagePlus className="size-5" />{t('uploadImage')}</span>}
            </button>
            <input ref={fileRef} type="file" accept="image/jpeg,image/png" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} />
          </div>
        </div>
        </fieldset>
        <p className="text-xs text-muted-foreground">{t('help')}</p>
        </div>
        <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button type="button" onClick={() => void submit()} disabled={busy || uploading || reading || !image || !primaryText.trim()}>
            {busy && <Loader2 className="size-4 animate-spin" />} {t(replace ? 'editCreate' : 'create')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

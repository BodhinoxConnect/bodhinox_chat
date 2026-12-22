'use client';

// "New form" in Create ad (lead form ads): builds a Meta instant form on the
// connected Page (POST /api/meta-ads/leadforms) with the standard questions,
// up to five questions of the business's own, a privacy policy link (and its
// words) and a thank-you screen: heading, message and an optional website
// button. The new form is then chosen for the ad.

import { useState } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';

/** Mirrors LEAD_QUESTION_TYPES in src/lib/meta-ads/graph.ts (server-only). */
const QUESTIONS = ['FULL_NAME', 'PHONE', 'EMAIL', 'CITY', 'COMPANY_NAME', 'JOB_TITLE'] as const;

const HTTPS = /^https:\/\/\S+$/;

export function LeadFormDialog({ open, onOpenChange, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; onCreated: (form: { id: string; name: string }) => void;
}) {
  const t = useTranslations('Ads.leadForm');
  const [name, setName] = useState('');
  const [questions, setQuestions] = useState<string[]>(['FULL_NAME', 'PHONE']);
  const [custom, setCustom] = useState<string[]>([]);
  const [privacyUrl, setPrivacyUrl] = useState('');
  const [privacyText, setPrivacyText] = useState('');
  const [thankYouTitle, setThankYouTitle] = useState('');
  const [thankYou, setThankYou] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [busy, setBusy] = useState(false);

  const websiteOk = !websiteUrl.trim() || HTTPS.test(websiteUrl.trim());
  const valid = !!name.trim() && (questions.includes('PHONE') || questions.includes('EMAIL')) && HTTPS.test(privacyUrl.trim())
    && websiteOk && custom.every((c) => c.trim());

  const save = async () => {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/leadforms', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(), questions, customQuestions: custom.map((c) => c.trim()), privacyUrl: privacyUrl.trim(),
          ...(privacyText.trim() ? { privacyText: privacyText.trim() } : {}),
          ...(thankYouTitle.trim() ? { thankYouTitle: thankYouTitle.trim() } : {}),
          ...(thankYou.trim() ? { thankYouBody: thankYou.trim() } : {}),
          ...(websiteUrl.trim() ? { websiteUrl: websiteUrl.trim() } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { form?: { id: string; name: string }; error?: string };
      if (!res.ok || !body.form) throw new Error(body.error ?? 'generic');
      toast.success(t('created'));
      onCreated(body.form);
      onOpenChange(false);
      setName(''); setCustom([]); setThankYouTitle(''); setThankYou(''); setWebsiteUrl('');
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      toast.error(t.has(`errors.${code}`) ? t(`errors.${code}`) : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <SheetContent side="right" size="lg" className="gap-0 p-0" data-testid="lead-form-dialog">
        <SheetHeader className="border-b border-border/50 pr-12">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('description')}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="lead-form-name">{t('name')}</Label>
            <Input id="lead-form-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder={t('namePlaceholder')} />
          </div>
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium text-foreground">{t('questions')}</legend>
            <div className="flex flex-wrap gap-1.5">
              {QUESTIONS.map((q) => (
                <button key={q} type="button" aria-pressed={questions.includes(q)}
                  onClick={() => setQuestions(questions.includes(q) ? questions.filter((x) => x !== q) : [...questions, q])}
                  className={cn('rounded-full border px-2.5 py-1 text-xs', questions.includes(q) ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted')}>
                  {t(`types.${q}`)}
                </button>
              ))}
            </div>
            {!questions.includes('PHONE') && !questions.includes('EMAIL') && <p className="text-xs text-destructive">{t('needContact')}</p>}
          </fieldset>
          <div className="space-y-1.5">
            <p className="text-sm font-medium text-foreground">{t('custom')}</p>
            {custom.map((c, i) => (
              <div key={i} className="flex gap-2">
                <Input aria-label={t('customLabel', { n: i + 1 })} value={c} maxLength={200} placeholder={t('customPlaceholder')}
                  onChange={(e) => setCustom(custom.map((x, j) => (j === i ? e.target.value : x)))} />
                <Button type="button" variant="ghost" size="icon" aria-label={t('removeQuestion')} onClick={() => setCustom(custom.filter((_, j) => j !== i))}>
                  <X className="size-4" />
                </Button>
              </div>
            ))}
            {custom.length < 5 && (
              <Button type="button" variant="outline" size="sm" onClick={() => setCustom([...custom, ''])}><Plus className="size-3.5" /> {t('addQuestion')}</Button>
            )}
          </div>
          <section aria-label={t('privacySection')} className="space-y-3 border-t border-separator pt-4">
          <h3 className="text-[15px] font-semibold text-foreground">{t('privacySection')}</h3>
          <div className="space-y-1">
            <Label htmlFor="lead-form-privacy">{t('privacyUrl')}</Label>
            <Input id="lead-form-privacy" type="url" value={privacyUrl} onChange={(e) => setPrivacyUrl(e.target.value)} placeholder="https://" />
            <p className="text-xs text-muted-foreground">{t('privacyHelp')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="lead-form-privacy-text">{t('privacyText')}</Label>
            <Input id="lead-form-privacy-text" value={privacyText} maxLength={70} onChange={(e) => setPrivacyText(e.target.value)} placeholder={t('privacyTextPlaceholder')} />
          </div>
          </section>
          <section aria-label={t('thankYouSection')} className="space-y-3 border-t border-separator pt-4">
          <div>
            <h3 className="text-[15px] font-semibold text-foreground">{t('thankYouSection')}</h3>
            <p className="text-xs text-muted-foreground">{t('thankYouHelp')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="lead-form-thanks-title">{t('thankYouTitle')}</Label>
            <Input id="lead-form-thanks-title" value={thankYouTitle} maxLength={60} onChange={(e) => setThankYouTitle(e.target.value)} placeholder={t('thankYouTitlePlaceholder')} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="lead-form-thanks">{t('thankYou')}</Label>
            <Input id="lead-form-thanks" value={thankYou} maxLength={160} onChange={(e) => setThankYou(e.target.value)} placeholder={t('thankYouPlaceholder')} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="lead-form-website">{t('websiteUrl')}</Label>
            <Input id="lead-form-website" type="url" value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} placeholder="https://"
              aria-invalid={!websiteOk || undefined} aria-describedby="lead-form-website-help" />
            <p id="lead-form-website-help" className={cn('text-xs', websiteOk ? 'text-muted-foreground' : 'text-destructive')}>{websiteOk ? t('websiteHelp') : t('websiteInvalid')}</p>
          </div>
          </section>
        </div>
        </div>
        <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>{t('cancel')}</Button>
          <Button type="button" onClick={() => void save()} disabled={!valid || busy}>
            {busy && <Loader2 className="size-3.5 animate-spin" />} {t('create')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

'use client';

// "New form" in Create ad (lead form ads): builds a Meta instant form on the
// connected Page (POST /api/meta-ads/leadforms) with more or better leads
// (people check their answers), an optional intro, the standard questions, up
// to five questions of the business's own (short answer or multiple choice), a
// privacy policy link (and its words) and a thank-you screen: heading, message
// and a button (none, website, or a WhatsApp chat with the Page's own linked
// number; Meta takes no other number). The new form is then chosen for the ad.
// Three steps (questions, privacy, thank-you) beside a live phone preview.

import { useEffect, useRef, useState } from 'react';
import { Briefcase, Building2, Check, Loader2, Mail, MapPin, Phone, Plus, User, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import type { MetaAdsStatus } from '@/components/settings/use-meta-connection';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { LeadFormPreview, type LeadFormButton, type LeadFormQuestion, type LeadFormStep } from './lead-form-preview';
import { showStep, STEP_WINDOW, StepPanes } from './step-panes';

/** Mirrors LEAD_QUESTION_TYPES in src/lib/meta-ads/graph.ts (server-only). */
const QUESTIONS = ['FULL_NAME', 'PHONE', 'EMAIL', 'CITY', 'COMPANY_NAME', 'JOB_TITLE'] as const;

const ICONS = { FULL_NAME: User, PHONE: Phone, EMAIL: Mail, CITY: MapPin, COMPANY_NAME: Building2, JOB_TITLE: Briefcase } as const;

const STEPS: LeadFormStep[] = ['questions', 'privacy', 'thanks'];

const HTTPS = /^https:\/\/\S+$/;
/** Meta's terms for lead ads, on Meta's own site. */
export const LEAD_TERMS = 'https://www.facebook.com/legal/leadgen/tos';

/** 2 or more filled choices, none twice (the server checks the same). */
const optionsOk = (options: string[]) =>
  options.every((o) => o.trim()) && new Set(options.map((o) => o.trim().toLowerCase())).size === options.length;

export function LeadFormDialog({ open, onOpenChange, onCreated, pageName = null, target, choosePage = false }: {
  open: boolean; onOpenChange: (open: boolean) => void; onCreated: (form: { id: string; name: string }) => void;
  /** For the preview only. */
  pageName?: string | null;
  /** The Page it is made on and an ad account of its login; else the first login's first Page. */
  target?: { adAccountId: string; pageId: string };
  /** Several logins are on: ask here which connected Page. */
  choosePage?: boolean;
}) {
  const t = useTranslations('Ads.leadForm');
  const tc = useTranslations('Ads.create');
  const bodyRef = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<LeadFormStep>('questions');
  const [name, setName] = useState('');
  const [questions, setQuestions] = useState<string[]>(['FULL_NAME', 'PHONE']);
  const [custom, setCustom] = useState<LeadFormQuestion[]>([]);
  const [higherIntent, setHigherIntent] = useState(false);
  const [intro, setIntro] = useState<{ title: string; text: string } | null>(null);
  const [privacyUrl, setPrivacyUrl] = useState('');
  const [privacyText, setPrivacyText] = useState('');
  const [thankYouTitle, setThankYouTitle] = useState('');
  const [thankYou, setThankYou] = useState('');
  const [button, setButton] = useState<LeadFormButton>('none');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [pages, setPages] = useState<{ adAccountId: string; pageId: string; name: string | null }[]>([]);
  const [pageChoice, setPageChoice] = useState('');
  useEffect(() => {
    if (!open || !choosePage) return;
    let live = true;
    authFetch('/api/meta-ads/status', { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); return (await res.json()) as MetaAdsStatus; })
      .then((status) => {
        if (!live || !status.enabled) return;
        setPages((status.pages ?? []).flatMap((p) => {
          const login = status.connections?.find((c) => c.id === p.connectionId);
          return login?.status === 'active' && login.adAccountId ? [{ adAccountId: login.adAccountId, pageId: p.pageId, name: p.name }] : [];
        }));
      })
      .catch(() => { /* then the first login's first Page, as the server does without a choice */ });
    return () => { live = false; };
  }, [open, choosePage]);
  const page = pages.find((p) => p.pageId === pageChoice) ?? pages[0];
  const where = target ?? (page && { adAccountId: page.adAccountId, pageId: page.pageId });
  const shownPageName = !target && page ? page.name : pageName;

  const privacyOk = HTTPS.test(privacyUrl.trim());
  const websiteOk = HTTPS.test(websiteUrl.trim());
  const hasContact = questions.includes('PHONE') || questions.includes('EMAIL');
  const missingIn = (i: number) => {
    if (i === 0) {
      if (!name.trim()) return 'name';
      if (intro && !(intro.title.trim() && intro.text.trim())) return 'intro';
      if (!hasContact) return 'contact';
      if (!custom.every((c) => c.label.trim())) return 'custom';
      return custom.every((c) => !c.options || optionsOk(c.options)) ? null : 'options';
    }
    if (i === 1) return privacyOk ? null : 'privacy';
    return button !== 'website' || websiteOk ? null : 'website';
  };
  const at = STEPS.indexOf(step);
  const stepValid = STEPS.map((_, i) => !missingIn(i));
  const missing = missingIn(at);
  const valid = stepValid.every(Boolean);

  const go = (next: LeadFormStep) => {
    setStep(next);
    // The new step starts at its top, and the keyboard and screen reader start there too.
    requestAnimationFrame(() => {
      showStep(bodyRef.current);
    });
  };

  const close = () => {
    onOpenChange(false);
    setStep('questions');
  };

  const setQuestion = (i: number, next: LeadFormQuestion) => setCustom(custom.map((x, j) => (j === i ? next : x)));

  const save = async () => {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/leadforms', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...where, name: name.trim(), questions, privacyUrl: privacyUrl.trim(),
          customQuestions: custom.map((c) => (c.options ? { label: c.label.trim(), options: c.options.map((o) => o.trim()) } : c.label.trim())),
          ...(higherIntent ? { higherIntent: true } : {}),
          ...(intro ? { intro: { title: intro.title.trim(), text: intro.text.trim() } } : {}),
          ...(privacyText.trim() ? { privacyText: privacyText.trim() } : {}),
          ...(thankYouTitle.trim() ? { thankYouTitle: thankYouTitle.trim() } : {}),
          ...(thankYou.trim() ? { thankYouBody: thankYou.trim() } : {}),
          button,
          ...(button === 'website' ? { websiteUrl: websiteUrl.trim() } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { form?: { id: string; name: string }; error?: string };
      if (!res.ok || !body.form) throw new Error(body.error ?? 'generic');
      toast.success(t('created'));
      onCreated(body.form);
      close();
      setName(''); setCustom([]); setHigherIntent(false); setIntro(null); setThankYouTitle(''); setThankYou(''); setButton('none'); setWebsiteUrl('');
    } catch (error) {
      const sent = error instanceof Error ? error.message : 'generic';
      // Meta's refusal has no reason here; with this button the likely one is a Page without WhatsApp.
      const code = sent === 'meta_error' && button === 'whatsapp' ? 'whatsapp' : sent;
      toast.error(t.has(`errors.${code}`) ? t(`errors.${code}`) : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  const questionsStep = (
    <div className="space-y-3">
      {!target && pages.length > 1 && (
        <div className="space-y-1">
          <Label htmlFor="lead-form-page">{tc('page')}</Label>
          <OptionSelect id="lead-form-page" value={page.pageId} onValueChange={setPageChoice} options={pages.map((p) => ({ value: p.pageId, label: p.name ?? p.pageId }))} />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="lead-form-name">{t('name')}</Label>
        <Input id="lead-form-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder={t('namePlaceholder')} />
      </div>
      <div className="space-y-1">
        <SegmentedControl<'more' | 'better'> aria-label={t('goal')} value={higherIntent ? 'better' : 'more'} onValueChange={(v) => setHigherIntent(v === 'better')}
          options={[{ value: 'more', label: t('goalMore') }, { value: 'better', label: t('goalBetter') }]} />
        <p className="text-xs text-muted-foreground">{higherIntent ? t('goalBetterHelp') : t('goalMoreHelp')}</p>
      </div>
      {intro ? (
        <div className="space-y-2 rounded-xl border border-separator bg-grouped-surface p-2">
          <div className="flex items-center gap-2">
            <Input aria-label={t('introTitle')} value={intro.title} maxLength={60} placeholder={t('introTitlePlaceholder')}
              onChange={(e) => setIntro({ ...intro, title: e.target.value })} />
            <Button type="button" variant="ghost" size="icon" className="pointer-coarse:size-11" aria-label={t('removeIntro')} onClick={() => setIntro(null)}>
              <X className="size-4" />
            </Button>
          </div>
          <Input aria-label={t('introText')} value={intro.text} maxLength={200} placeholder={t('introTextPlaceholder')}
            onChange={(e) => setIntro({ ...intro, text: e.target.value })} />
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => setIntro({ title: '', text: '' })}>
          <Plus className="size-3.5" /> {t('addIntro')}
        </Button>
      )}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium text-foreground">{t('questions')}</legend>
        <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:grid-cols-3">
          {QUESTIONS.map((q) => {
            const on = questions.includes(q);
            const Icon = ICONS[q];
            return (
              <button key={q} type="button" aria-pressed={on}
                onClick={() => setQuestions(on ? questions.filter((x) => x !== q) : [...questions, q])}
                className={cn('flex min-h-11 min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2 text-start text-sm font-medium text-foreground outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50',
                  on ? 'border-primary bg-primary/[0.06]' : 'border-border hover:bg-muted/50')}>
                <Icon className={cn('size-4 shrink-0', on ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
                <span className="min-w-0 flex-1 leading-tight wrap-anywhere">{t(`types.${q}`)}</span>
                <span aria-hidden className={cn('flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground', !on && 'invisible')}>
                  <Check className="size-3" />
                </span>
              </button>
            );
          })}
        </div>
        {!hasContact && <p className="text-xs text-destructive">{t('needContact')}</p>}
      </fieldset>
      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">{t('custom')}</p>
        <div className={cn(custom.length > 0 && 'space-y-2 rounded-xl border border-separator bg-grouped-surface p-2')}>
          {custom.map((c, i) => (
            <div key={i} className="space-y-2">
              <div className="flex items-center gap-2">
                <Input aria-label={t('customLabel', { n: i + 1 })} value={c.label} maxLength={200} placeholder={t('customPlaceholder')}
                  onChange={(e) => setQuestion(i, { ...c, label: e.target.value })} />
                <Button type="button" variant="ghost" size="icon" className="pointer-coarse:size-11" aria-label={t('removeQuestion')} onClick={() => setCustom(custom.filter((_, j) => j !== i))}>
                  <X className="size-4" />
                </Button>
              </div>
              <SegmentedControl<'short' | 'choice'> size="sm" aria-label={t('answerType')} value={c.options ? 'choice' : 'short'}
                onValueChange={(v) => setQuestion(i, { label: c.label, options: v === 'choice' ? ['', ''] : null })}
                options={[{ value: 'short', label: t('shortAnswer') }, { value: 'choice', label: t('multipleChoice') }]} />
              {c.options && (
                <div className="space-y-2 ps-4">
                  {c.options.map((option, k) => (
                    <div key={k} className="flex items-center gap-2">
                      <Input aria-label={t('optionLabel', { n: k + 1 })} value={option} maxLength={100} placeholder={t('optionLabel', { n: k + 1 })}
                        onChange={(e) => setQuestion(i, { ...c, options: c.options!.map((x, j) => (j === k ? e.target.value : x)) })} />
                      <Button type="button" variant="ghost" size="icon" className="pointer-coarse:size-11" aria-label={t('removeOption')} disabled={c.options!.length <= 2}
                        onClick={() => setQuestion(i, { ...c, options: c.options!.filter((_, j) => j !== k) })}>
                        <X className="size-4" />
                      </Button>
                    </div>
                  ))}
                  {c.options.length < 10 && (
                    <Button type="button" variant="ghost" size="sm" className="pointer-coarse:min-h-11" onClick={() => setQuestion(i, { ...c, options: [...c.options!, ''] })}>
                      <Plus className="size-3.5" /> {t('addOption')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
          {custom.length < 5 && (
            <Button type="button" variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => setCustom([...custom, { label: '', options: null }])}>
              <Plus className="size-3.5" /> {t('addQuestion')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  const privacyStep = (
    <section aria-label={t('privacySection')} className="space-y-4">
      <div className="space-y-1">
        <Label htmlFor="lead-form-privacy">{t('privacyUrl')}</Label>
        <Input id="lead-form-privacy" type="url" value={privacyUrl} onChange={(e) => setPrivacyUrl(e.target.value)} placeholder="https://"
          aria-invalid={(!!privacyUrl.trim() && !privacyOk) || undefined} aria-describedby="lead-form-privacy-help" />
        <p id="lead-form-privacy-help" className={cn('text-xs', !privacyUrl.trim() || privacyOk ? 'text-muted-foreground' : 'text-destructive')}>
          {!privacyUrl.trim() || privacyOk ? t('privacyHelp') : t('websiteInvalid')}
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="lead-form-privacy-text">{t('privacyText')}</Label>
        <Input id="lead-form-privacy-text" value={privacyText} maxLength={70} onChange={(e) => setPrivacyText(e.target.value)} placeholder={t('privacyTextPlaceholder')} />
      </div>
      <p className="text-xs text-muted-foreground">
        {t('terms')}{' '}
        <a href={LEAD_TERMS} target="_blank" rel="noopener noreferrer"
          className="inline-flex items-center rounded-sm text-primary underline outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          {t('termsLink')}
        </a>
      </p>
    </section>
  );

  const thanksStep = (
    <section aria-label={t('thankYouSection')} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t('thankYouHelp')}</p>
      <div className="space-y-1">
        <Label htmlFor="lead-form-thanks-title">{t('thankYouTitle')}</Label>
        <Input id="lead-form-thanks-title" value={thankYouTitle} maxLength={60} onChange={(e) => setThankYouTitle(e.target.value)} placeholder={t('thankYouTitlePlaceholder')} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="lead-form-thanks">{t('thankYou')}</Label>
        <Input id="lead-form-thanks" value={thankYou} maxLength={160} onChange={(e) => setThankYou(e.target.value)} placeholder={t('thankYouPlaceholder')} />
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">{t('button')}</p>
        <SegmentedControl<LeadFormButton> aria-label={t('button')} value={button} onValueChange={setButton}
          options={[{ value: 'none', label: t('buttonNone') }, { value: 'website', label: t('buttonWebsite') }, { value: 'whatsapp', label: 'WhatsApp' }]} />
        <p className="text-xs text-muted-foreground" aria-live="polite">{button === 'whatsapp' ? t('whatsappHelp') : ''}</p>
      </div>
      {button === 'website' && (
        <div className="space-y-1">
          <Label htmlFor="lead-form-website">{t('websiteUrl')}</Label>
          <Input id="lead-form-website" type="url" value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} placeholder="https://"
            aria-invalid={(!!websiteUrl.trim() && !websiteOk) || undefined} aria-describedby="lead-form-website-help" />
          <p id="lead-form-website-help" className={cn('text-xs', !websiteUrl.trim() || websiteOk ? 'text-muted-foreground' : 'text-destructive')}>
            {!websiteUrl.trim() || websiteOk ? t('websiteHelp') : t('websiteInvalid')}
          </p>
        </div>
      )}
    </section>
  );

  return (
    <Sheet open={open} onOpenChange={(next) => { if (busy) return; if (next) onOpenChange(true); else close(); }}>
      <SheetContent side="right" size="2xl" className={cn('gap-0 p-0', STEP_WINDOW)} data-testid="lead-form-dialog">
        <StepPanes
          header={(
            <SheetHeader className="gap-3 border-b border-border/50">
              <div className="space-y-0.5 pe-10 lg:pe-0">
                <SheetTitle>{t('title')}</SheetTitle>
                <SheetDescription>{t('description')}</SheetDescription>
              </div>
              <ol className="flex items-center gap-1 sm:gap-2" aria-label={tc('stepsLabel')}>
                {STEPS.map((key, i) => {
                  const current = key === step;
                  const done = i < at && stepValid[i];
                  return (
                    <li key={key} className="flex min-w-0 items-center gap-1 sm:gap-2">
                      {i > 0 && <span aria-hidden className="h-px w-3 shrink-0 bg-border sm:w-6" />}
                      <button type="button" aria-current={current ? 'step' : undefined} onClick={() => go(key)}
                        // A step opens once every step before it is complete.
                        disabled={!current && !stepValid.slice(0, i).every(Boolean)}
                        className={cn('flex min-h-8 min-w-0 items-center gap-2 rounded-full py-1 ps-1 pe-1 text-[13px] outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60 sm:pe-2.5 pointer-coarse:min-h-11',
                          current ? 'pe-2.5 font-semibold text-foreground' : 'text-muted-foreground enabled:hover:text-foreground')}>
                        <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums',
                          current ? 'bg-primary text-primary-foreground' : done ? 'bg-primary/15 text-primary' : 'bg-muted')}>
                          {done ? <Check className="size-3.5" aria-label={tc('sectionDone')} /> : i + 1}
                        </span>
                        <span className={cn('truncate', !current && 'max-sm:sr-only')}>{t(`steps.${key}`)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </SheetHeader>
          )}
          footer={(
            <SheetFooter className="flex-row flex-wrap items-center justify-end border-t border-border/50">
              <span className="me-auto text-xs text-muted-foreground" aria-live="polite">{missing ? t(`missing.${missing}`) : ''}</span>
              {at === 0
                ? <Button type="button" variant="outline" onClick={close} disabled={busy}>{t('cancel')}</Button>
                : <Button type="button" variant="ghost" onClick={() => go(STEPS[at - 1])} disabled={busy}>{tc('back')}</Button>}
              {step !== 'thanks' ? (
                <Button type="button" onClick={() => go(STEPS[at + 1])} disabled={!stepValid[at]}>{tc('next')}</Button>
              ) : (
                // The second click of a double click on Next must not add the form.
                <Button type="button" onClick={(e) => { if (e.detail < 2) void save(); }} disabled={!valid || busy}>
                  {busy && <Loader2 className="size-3.5 animate-spin" />} {t('create')}
                </Button>
              )}
            </SheetFooter>
          )}
          bodyRef={bodyRef} label={t(`steps.${step}`)}
          preview={(
            <LeadFormPreview step={step} pageName={shownPageName} questions={questions} custom={custom} intro={intro} higherIntent={higherIntent} privacyText={privacyText}
              thankYouTitle={thankYouTitle} thankYou={thankYou} button={button} />
          )}>
          {step === 'questions' ? questionsStep : step === 'privacy' ? privacyStep : thanksStep}
        </StepPanes>
      </SheetContent>
    </Sheet>
  );
}

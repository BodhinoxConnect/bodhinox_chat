'use client';

// The ready-made template library (GET /api/whatsapp/templates/library):
// starter WhatsApp templates by use case (sales, festivals and seasons, cart
// reminders, order updates, appointments, payments, welcome and feedback)
// and industry. Each card has Preview, which shows it in the phone on the
// right (inline under the card on narrow screens), and Use, which opens the
// template editor prefilled. Nothing is saved or sent to Meta from here.

import { useEffect, useMemo, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react';
import { CalendarCheck, CreditCard, Eye, Heart, LayoutGrid, Loader2, Package, PartyPopper, Search, ShoppingCart, Tag } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { TEMPLATE_LIBRARY_USE_CASES, type LibraryWording, type TemplateLibraryUseCase } from '@/lib/whatsapp/template-library';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InfoHint } from '@/components/ui/info-hint';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { TemplatePhonePreview } from './template-phone-preview';
import { TemplatePreview } from './template-preview';
import {
  filterLibrary,
  libraryDraft,
  type LibraryEntry,
  type LibraryFilter,
} from './template-studio-helpers';
import type { TemplateDraftInput } from './types';

interface LibraryResponse {
  language: string;
  templates: LibraryEntry[];
  /** The wordings to choose from; absent when there is only the default. */
  wordings?: LibraryWording[];
}

type Icon = ComponentType<{ className?: string }>;

/** Each use case's colour (Apple's system colours) and icon, so the library reads at a glance, as AiSensy's does. */
const USE_CASE_LOOK: Record<TemplateLibraryUseCase, { color: string; icon: Icon }> = {
  offers: { color: '#ff9500', icon: Tag },
  festivals: { color: '#ff2d55', icon: PartyPopper },
  cart: { color: '#af52de', icon: ShoppingCart },
  orders: { color: '#007aff', icon: Package },
  appointments: { color: '#30b0c7', icon: CalendarCheck },
  payments: { color: '#34c759', icon: CreditCard },
  engagement: { color: '#5856d6', icon: Heart },
};
const ALL_LOOK = { color: 'var(--primary)', icon: LayoutGrid as Icon };
/** The colour as a CSS variable, read by the classes below as var(--uc). */
const tint = (color: string) => ({ '--uc': color }) as CSSProperties;

/** Marketing and Utility as soft coloured badges. */
const CATEGORY_BADGE: Record<string, string> = {
  Marketing: 'bg-[#ff9500]/15 text-[#c26a00] dark:text-[#ffb340]',
  Utility: 'bg-[#007aff]/15 text-[#0062cc] dark:text-[#5ac8fa]',
};

/** A message's text with its samples in place of {{1}}, {{2}}… for the card's bubble. */
const sampleText = (entry: LibraryEntry) =>
  entry.body_text.replace(/\{\{(\d+)\}\}/g, (all, n: string) => entry.sample_values.body[Number(n) - 1] ?? all);

function Chip({
  active,
  onClick,
  look,
  children,
}: {
  active: boolean;
  onClick: () => void;
  look: { color: string; icon: Icon };
  children: ReactNode;
}) {
  const Glyph = look.icon;
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      style={tint(look.color)}
      className={cn(
        'inline-flex h-8 shrink-0 items-center whitespace-nowrap gap-1.5 rounded-full px-3 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:h-11',
        active
          ? 'bg-(--uc) text-white shadow-sm'
          : 'bg-[color-mix(in_srgb,var(--uc)_10%,transparent)] text-foreground hover:bg-[color-mix(in_srgb,var(--uc)_18%,transparent)]'
      )}
    >
      <Glyph className={cn('size-3.5', !active && 'text-(--uc)')} />
      {children}
    </button>
  );
}

const ALL = 'all';

/** Browse ready-made templates by use case and industry and start a draft from one. */
export function TemplateLibraryDialog({
  open,
  onOpenChange,
  onUse,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onUse: (draft: TemplateDraftInput) => void;
}) {
  const t = useTranslations('Templates.studio.library');
  const [loaded, setLoaded] = useState<Partial<Record<LibraryWording, LibraryResponse>>>({});
  const [wording, setWording] = useState<LibraryWording>('default');
  const data = loaded[wording] ?? null;
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<LibraryFilter>({
    query: '',
    industry: null,
    category: null,
    useCase: null,
  });
  const [previewSlug, setPreviewSlug] = useState<string | null>(null);

  // The library is static per locale: load each wording once, the first time it is shown.
  useEffect(() => {
    if (!open || data) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authFetch(`/api/whatsapp/templates/library${wording === 'hi' ? '?wording=hi' : ''}`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as LibraryResponse;
        if (!cancelled) {
          setLoaded((prev) => ({ ...prev, [wording]: body }));
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, data, attempt, wording]);

  const industries = useMemo(() => {
    const seen = new Map<string, string>();
    for (const e of data?.templates ?? []) seen.set(e.industry, e.industry_label);
    return [...seen];
  }, [data]);

  const shown = useMemo(
    () => filterLibrary(data?.templates ?? [], filter),
    [data, filter]
  );
  // The phone shows the chosen card while it is in the list, else the first one shown.
  const previewed = shown.find((e) => e.slug === previewSlug) ?? shown[0] ?? null;

  const use = (entry: LibraryEntry) => {
    if (!data) return;
    onUse(libraryDraft(entry, data.language));
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="campaigns.templates.library" className="flex max-h-[90vh] flex-col sm:max-w-5xl lg:grid lg:h-[90vh] lg:grid-cols-[minmax(0,1fr)_18rem] lg:grid-rows-[auto_auto_minmax(0,1fr)] lg:gap-x-6">
        <DialogHeader>
          <div className="flex items-center gap-0.5">
            <DialogTitle>{t('title')}</DialogTitle>
            <InfoHint text={t('description')} />
          </div>
        </DialogHeader>

        <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                value={filter.query}
                onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
                placeholder={t('search')}
                aria-label={t('search')}
                className="pl-8"
              />
            </div>
            <OptionSelect
              aria-label={t('industry')}
              className="sm:w-48"
              value={filter.industry ?? ALL}
              onValueChange={(v) => setFilter((f) => ({ ...f, industry: v === ALL ? null : v }))}
              options={[
                { value: ALL, label: t('allIndustries') },
                ...industries.map(([id, label]) => ({ value: id, label })),
              ]}
            />
          </div>
          {(loaded.default?.wordings?.length ?? 0) > 1 && (
            <SegmentedControl<LibraryWording>
              aria-label={t('wordingLabel')}
              value={wording}
              onValueChange={(next) => {
                setFailed(false);
                setWording(next);
              }}
              options={[
                { value: 'default', label: t('wordingDefault') },
                { value: 'hi', label: t('wordingHi') },
              ]}
            />
          )}
          {/* One sideways-scrolling row on a phone; wraps on wider screens. */}
          <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 [scrollbar-width:none] sm:flex-wrap" role="group" aria-label={t('useCase')}>
            <Chip
              active={!filter.useCase}
              look={ALL_LOOK}
              onClick={() => setFilter((f) => ({ ...f, useCase: null }))}
            >
              {t('allUseCases')}
            </Chip>
            {TEMPLATE_LIBRARY_USE_CASES.map((useCase) => (
              <Chip
                key={useCase}
                active={filter.useCase === useCase}
                look={USE_CASE_LOOK[useCase]}
                onClick={() => setFilter((f) => ({ ...f, useCase }))}
              >
                {t(`useCases.${useCase}`)}
              </Chip>
            ))}
          </div>
        </div>

        <div className="-m-1 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-4 overflow-y-auto p-1">
          {failed ? (
            <div className="flex items-center gap-2 py-6 text-sm text-destructive" role="alert">
              {t('loadFailed')}
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setFailed(false);
                  setAttempt((n) => n + 1);
                }}
              >
                {t('retry')}
              </Button>
            </div>
          ) : !data ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden /> {t('loading')}
            </div>
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{t('noMatch')}</p>
          ) : (
            <>
              <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3 sm:grid-cols-2" data-testid="template-library-list">
                {shown.map((entry) => {
                  const active = previewed?.slug === entry.slug;
                  const look = USE_CASE_LOOK[entry.use_case] ?? ALL_LOOK;
                  const Glyph = look.icon;
                  return (
                    <li
                      key={entry.slug}
                      style={tint(look.color)}
                      className={cn(
                        'flex flex-col gap-3 rounded-2xl bg-card p-3.5 shadow-[var(--depth)] ring-2 transition-[box-shadow] duration-150 hover:shadow-[var(--depth-hover)]',
                        active ? 'ring-(--uc)' : 'ring-transparent'
                      )}
                    >
                      <div className="flex items-start gap-2.5">
                        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-[color-mix(in_srgb,var(--uc)_15%,transparent)] text-(--uc)">
                          <Glyph className="size-[18px]" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-semibold">{entry.title}</p>
                          <p className="line-clamp-2 text-xs text-muted-foreground">
                            {entry.description}
                          </p>
                        </div>
                        <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', CATEGORY_BADGE[entry.category] ?? 'bg-muted text-muted-foreground')}>
                          {t(`categories.${entry.category}`)}
                        </span>
                      </div>
                      {/* The message itself, as a small WhatsApp bubble on the chat wallpaper. */}
                      <div aria-hidden className="rounded-xl bg-[#efeae2] p-2 dark:bg-[#0b141a]">
                        <p className="rounded-[4px_12px_12px_12px] bg-white px-2.5 py-1.5 text-xs leading-snug text-[#111] shadow-sm dark:bg-[#202c33] dark:text-white dark:shadow-none">
                          <span className="line-clamp-3">{sampleText(entry)}</span>
                        </p>
                      </div>
                      {active && previewSlug === entry.slug && (
                        <div className="lg:hidden">
                          <TemplatePreview template={libraryDraft(entry, data.language)} />
                        </div>
                      )}
                      <div className="mt-auto flex items-center justify-between gap-2">
                        <span className="truncate text-xs text-muted-foreground">
                          {t(`useCases.${entry.use_case}`)} · {entry.industry_label}
                        </span>
                        <div className="flex shrink-0 gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-pressed={active}
                            onClick={() => setPreviewSlug(entry.slug)}
                            aria-label={t('previewNamed', { title: entry.title })}
                          >
                            <Eye className="size-3.5" aria-hidden /> {t('preview')}
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => use(entry)}
                            aria-label={t('useNamed', { title: entry.title })}
                          >
                            {t('use')}
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>

        {/* Beside everything, the dialog's full height: the phone keeps a phone's shape (about twice as tall as
            wide) and gets narrower, not squashed, in a short window. */}
        {previewed && data && (
          <aside
            className="col-start-2 row-start-1 row-end-4 hidden space-y-3 self-center pt-6 lg:block"
            aria-label={t('previewOf', { title: previewed.title })}
            data-testid="template-library-preview"
          >
            <TemplatePhonePreview
              template={libraryDraft(previewed, data.language)}
              className="max-w-[clamp(228px,calc(43vh-56px),280px)]"
            />
            <div className="flex justify-center">
              <Button onClick={() => use(previewed)}>{t('use')}</Button>
            </div>
          </aside>
        )}
      </DialogContent>
    </Dialog>
  );
}

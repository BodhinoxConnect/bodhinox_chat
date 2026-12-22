'use client';

// The ready-made template library (GET /api/whatsapp/templates/library):
// starter WhatsApp templates by use case (sales, festivals and seasons, cart
// reminders, order updates, appointments, payments, welcome and feedback)
// and industry. Each card has Preview, which shows it in the phone on the
// right (inline under the card on narrow screens), and Use, which opens the
// template editor prefilled. Nothing is saved or sent to Meta from here.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Eye, Loader2, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { TEMPLATE_LIBRARY_USE_CASES, type LibraryWording } from '@/lib/whatsapp/template-library';
import { Badge } from '@/components/ui/badge';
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

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'rounded-full border px-2.5 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none',
        active
          ? 'border-primary bg-primary/15 text-primary'
          : 'border-border text-muted-foreground hover:bg-muted'
      )}
    >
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
      <DialogContent data-support-area="campaigns.templates.library" className="flex max-h-[90vh] flex-col sm:max-w-5xl">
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
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('useCase')}>
            <Chip
              active={!filter.useCase}
              onClick={() => setFilter((f) => ({ ...f, useCase: null }))}
            >
              {t('allUseCases')}
            </Chip>
            {TEMPLATE_LIBRARY_USE_CASES.map((useCase) => (
              <Chip
                key={useCase}
                active={filter.useCase === useCase}
                onClick={() => setFilter((f) => ({ ...f, useCase }))}
              >
                {t(`useCases.${useCase}`)}
              </Chip>
            ))}
          </div>
        </div>

        <div className="-mx-1 grid min-h-0 flex-1 gap-4 overflow-y-auto px-1 lg:grid-cols-[minmax(0,1fr)_18rem]">
          {failed ? (
            <div className="flex items-center gap-2 py-6 text-sm text-destructive lg:col-span-2" role="alert">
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
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground lg:col-span-2" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden /> {t('loading')}
            </div>
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground lg:col-span-2">{t('noMatch')}</p>
          ) : (
            <>
              <ul className="grid content-start gap-3 sm:grid-cols-2" data-testid="template-library-list">
                {shown.map((entry) => {
                  const active = previewed?.slug === entry.slug;
                  return (
                    <li
                      key={entry.slug}
                      className={cn(
                        'flex flex-col gap-2 rounded-xl border bg-card p-3 transition-shadow duration-150 hover:shadow-sm',
                        active ? 'border-primary/60' : 'border-border'
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium">{entry.title}</p>
                          <p className="line-clamp-2 text-xs text-muted-foreground">
                            {entry.description}
                          </p>
                        </div>
                        <Badge variant="secondary">{t(`categories.${entry.category}`)}</Badge>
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
              {previewed && (
                <aside
                  className="hidden space-y-3 self-start lg:sticky lg:top-0 lg:block"
                  aria-label={t('previewOf', { title: previewed.title })}
                  data-testid="template-library-preview"
                >
                  <TemplatePhonePreview template={libraryDraft(previewed, data.language)} />
                  <Button
                    className="w-full"
                    onClick={() => use(previewed)}
                  >
                    {t('use')}
                  </Button>
                </aside>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

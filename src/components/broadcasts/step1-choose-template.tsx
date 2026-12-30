'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/data/client';
import { MessageTemplate } from '@/types';
import { AreaLink } from '@/components/auth/area-link';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FileText, ArrowRight, Search, Plus, RotateCw, Clock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import { campaignSelectable } from '@/components/broadcasts/template-selectable';
import { templateApprovalAutosendPublicEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { ClosedPart } from '@/components/auth/no-access';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { templateStatusConfig } from '@/lib/template-status';
import { templateLanguageForAppLocale } from '@/lib/whatsapp/template-languages';
import { TemplateEditorDialog } from '@/components/templates/template-editor-dialog';
import { emptyTemplateForm } from '@/components/templates/template-manager-helpers';
import { cn } from '@/lib/utils';
import { InfoHint } from '@/components/ui/info-hint';

const categoryColors: Record<string, string> = {
  Marketing: 'bg-primary/10 text-primary',
  Utility: 'bg-muted text-muted-foreground',
  Authentication: 'bg-muted text-muted-foreground',
};

interface Step1Props {
  selectedTemplate: MessageTemplate | null;
  onSelect: (template: MessageTemplate) => void;
  onNext: () => void;
  onBack: () => void;
  /** Product templates can be used here (backlog 75): their switch is on, and this is not version B. */
  products?: boolean;
  /** The editor offers them, also while version B is chosen. */
  productEditor?: boolean;
}

// With the switch on, a template in review can be picked too: the campaign sends once Meta approves it.
const autosend = templateApprovalAutosendPublicEnabled();
const listed = (tpl: MessageTemplate) => tpl.status === 'APPROVED' || (autosend && tpl.status === 'PENDING');

/** A template campaign needs the templates part: without it the step says so instead of failing to load, and leads back. */
export function Step1ChooseTemplate(props: Step1Props) {
  const t = useTranslations('Broadcasts.wizard');
  if (!useAreaAccess().isClosed('templates')) return <ChooseTemplate {...props} />;
  return (
    <div className="space-y-6">
      <ClosedPart />
      <div className="border-t border-border pt-4">
        <Button variant="outline" onClick={props.onBack}>{t('back')}</Button>
      </div>
    </div>
  );
}

function ChooseTemplate({ selectedTemplate, onSelect, onNext, onBack, products = false, productEditor = products }: Step1Props) {
  const sendable = (tpl: MessageTemplate) => campaignSelectable(tpl, { allowPending: autosend, products });
  const t = useTranslations('Broadcasts.wizard');
  const tc = useTranslations('Campaigns.sendControls');
  // Writing a template is an admin action (the draft and submit routes require it).
  const canCreate = useCan('edit-settings', 'templates');
  const [query, setQuery] = useState('');
  // Every row of the account: approved ones are listed to pick, the rest only once written here.
  const [rows, setRows] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Templates written from this step, shown with their review status until approved.
  const [createdIds, setCreatedIds] = useState<string[]>([]);
  const [editorKey, setEditorKey] = useState(0);
  const [editorOpen, setEditorOpen] = useState(false);
  const knownIds = useRef<Set<string> | null>(null);

  async function loadTemplates(): Promise<MessageTemplate[]> {
    const db = createClient();
    const { data, error: fetchError } = await db
      .from('message_templates')
      .select('*')
      .order('created_at', { ascending: false })
      // Meta caps a WhatsApp Business Account at 250 templates; this bounds a multi-number workspace.
      .limit(1000);
    if (fetchError) throw fetchError;
    const fresh: MessageTemplate[] = data ?? [];
    setRows(fresh);
    return fresh;
  }

  useEffect(() => {
    loadTemplates()
      .catch((err) => setError(err instanceof Error ? err.message : t('chooseTemplate.errorLoad')))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Only APPROVED templates can be sent via Meta; anything else would 400 at broadcast time (in review: see `listed`).
  const templates = useMemo(() => rows.filter(listed), [rows]);
  const waiting = useMemo(
    () => rows.filter((tpl) => createdIds.includes(tpl.id) && !listed(tpl)),
    [rows, createdIds],
  );

  function openEditor() {
    knownIds.current = new Set(rows.map((r) => r.id));
    setEditorKey((k) => k + 1);
    setEditorOpen(true);
  }

  /** The editor's refresh: reload, note the rows it created, and pick one that is already approved. */
  async function refreshFromEditor(): Promise<MessageTemplate[]> {
    const fresh = await loadTemplates();
    const before = knownIds.current;
    if (before) {
      const added = fresh.filter((r) => !before.has(r.id));
      if (added.length) {
        setCreatedIds((ids) => [...ids, ...added.map((r) => r.id).filter((id) => !ids.includes(id))]);
        const approved = added.find(sendable);
        if (approved) onSelect(approved);
      }
    }
    return fresh;
  }

  /** Reload to see whether Meta has reviewed a template written here. */
  async function recheck() {
    setRefreshing(true);
    try {
      const fresh = await loadTemplates();
      const approved = fresh.find((r) => createdIds.includes(r.id) && sendable(r));
      if (approved && !selectedTemplate) onSelect(approved);
    } catch {
      /* the list keeps its last rows */
    } finally {
      setRefreshing(false);
    }
  }

  // Search by name, body text, category or language; the list is already in memory.
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return templates;
    return templates.filter((tpl) => [tpl.name, tpl.body_text, tpl.category, tpl.language]
      .some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)));
  }, [templates, query]);

  if (loading) {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
        {[0, 1, 2, 3, 4, 5].map((n) => <div key={n} className="h-32 animate-pulse rounded-xl bg-muted" />)}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
      </div>
    );
  }

  return (
    <div data-support-area="campaigns.new-broadcast.template" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-foreground">{t('chooseTemplate.title')}</h2>
        {canCreate && templates.length > 0 && (
          <Button variant="outline" size="sm" onClick={openEditor}>
            <Plus className="size-4" aria-hidden />
            {t('chooseTemplate.newTemplate')}
          </Button>
        )}
      </div>

      {waiting.length > 0 && (
        <div className="space-y-2 rounded-xl border border-border bg-muted/40 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
              <Clock className="size-3.5 text-muted-foreground" aria-hidden />
              {t('chooseTemplate.waitingTitle')}
              <InfoHint text={t('chooseTemplate.waitingHint')} />
            </p>
            <Button variant="ghost" size="sm" onClick={() => void recheck()} disabled={refreshing}>
              <RotateCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden />
              {t('chooseTemplate.checkStatus')}
            </Button>
          </div>
          <ul className="space-y-1.5">
            {waiting.map((tpl) => {
              const status = tpl.status ? templateStatusConfig[tpl.status] : undefined;
              return (
                <li key={tpl.id} className="flex items-center justify-between gap-2 rounded-lg bg-card px-3 py-2">
                  <span className="min-w-0 truncate font-mono text-[13px] text-foreground">{tpl.name}</span>
                  <span className={cn('shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium', status?.classes)}>
                    {status?.label ?? tpl.status}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {templates.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card">
          <FileText className="mb-2 h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('chooseTemplate.noTemplates')}</p>
          {/* A way forward, not a dead end: write one here, or open Templates. */}
          {canCreate ? (
            <Button variant="outline" size="sm" className="mt-3" onClick={openEditor}>
              <Plus className="size-4" aria-hidden />
              {t('chooseTemplate.createFirst')}
            </Button>
          ) : (
            <AreaLink hide href="/templates" className={buttonVariants({ variant: 'outline', size: 'sm', className: 'mt-3' })}>
              {t('chooseTemplate.createFirst')}
            </AreaLink>
          )}
        </div>
      ) : (
        <>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tc('templateSearch')}
            aria-label={tc('templateSearch')}
            className="h-11 pl-9 max-lg:bg-muted!"
          />
        </div>
        {shown.length === 0 && (
          <div className="flex h-32 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border">
            <p className="text-sm text-muted-foreground">{tc('templateNoMatches')}</p>
            <Button variant="outline" size="sm" onClick={() => setQuery('')}>{tc('templateClearSearch')}</Button>
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((template) => {
            const isSelected = selectedTemplate?.id === template.id;
            const catColor = categoryColors[template.category] ?? categoryColors.Utility;
            // Authentication templates carry a code typed for one person, and named placeholders cannot be filled; the server refuses both too.
            const refused = templateSendRefusal(template, 'campaign', { products });
            const selectable = sendable(template);

            return (
              <button
                key={template.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => { if (selectable) onSelect(template); }}
                disabled={!selectable}
                aria-describedby={refused ? `tpl-refused-${template.id}` : undefined}
                className={`flex flex-col gap-3 rounded-xl border p-4 text-left transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-60 ${
                  isSelected
                    ? 'border-primary bg-primary/10'
                    : 'border-border hover:bg-muted/60'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="min-w-0 truncate font-mono text-[13px] font-semibold text-foreground">{template.name}</h3>
                  <span
                    className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${catColor}`}
                  >
                    {template.category}
                  </span>
                </div>
                <p className="line-clamp-3 text-xs text-muted-foreground">{template.body_text}</p>
                {refused && (
                  <p id={`tpl-refused-${template.id}`} className="text-xs text-amber-700 dark:text-amber-400">
                    {templateKindOf(template) === 'authentication' ? t('chooseTemplate.authNotForCampaigns')
                      : isProductTemplateKind(template.template_kind) ? t('chooseTemplate.productsUnavailable') : refused}
                  </p>
                )}
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{template.language ?? 'en_US'}</span>
                  {/* Approved templates carry no chip; one in review says so. */}
                  {template.status === 'PENDING' && (
                    <span className={cn('rounded-full border px-2 py-0.5 text-[11px] font-medium', templateStatusConfig.PENDING.classes)}>
                      {templateStatusConfig.PENDING.label}
                    </span>
                  )}
                </div>
                {template.status === 'PENDING' && selectable && (
                  <p className="text-[11px] text-muted-foreground">{t('chooseTemplate.pendingSendsOnApproval')}</p>
                )}
              </button>
            );
          })}
        </div>
        </>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button variant="outline" onClick={onBack}>
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!selectedTemplate}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>

      {canCreate && editorKey > 0 && (
        <TemplateEditorDialog
          key={editorKey}
          open={editorOpen}
          onOpenChange={setEditorOpen}
          initial={emptyTemplateForm(templateLanguageForAppLocale())}
          editingId={null}
          draftId={null}
          productsEnabled={productEditor}
          onRefresh={refreshFromEditor}
        />
      )}
    </div>
  );
}

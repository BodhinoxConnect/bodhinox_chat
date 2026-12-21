'use client';
import { authFetch } from "@/lib/auth/client";

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus,
  Trash2,
  Loader2,
  RefreshCw,
  AlertCircle,
  Pencil,
  RotateCcw,
  Copy,
  History,
  BookOpen,
  Sparkles,
  Clock,
  Send,
  BarChart3,
  MoreHorizontal,
} from 'lucide-react';
import Link from 'next/link';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { OptionSelect } from '@/components/ui/option-select';
import { MoreMenu, PageHeader, type PageHeaderAction } from '@/components/ui/page-header';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SearchField, StatusPill, type PillTone } from '@/components/broadcasts/campaign-ui';
import { PHONE_SKIN } from '@/components/flows/phone-frame';
import { useTranslations } from 'next-intl';
import { Card, CardContent } from '@/components/ui/card';
import { InlineError } from '@/components/ui/inline-error';
import { SettingsPanelHead } from './settings-panel-head';
import { TemplatePreview } from '@/components/templates/template-preview';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import type { MessageTemplate, TemplateKind } from '@/types';
import { templateStatusConfig } from '@/lib/template-status';
import { templateLanguageForAppLocale } from '@/lib/whatsapp/template-languages';
import { templateApprovalAutosendPublicEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { cn } from '@/lib/utils';
import { NumberSelect, numberOptionLabel, pickableNumbers } from '@/components/settings/numbers/number-select';
import { FilterChips, FilterField, FiltersPanel, type FilterChip } from '@/components/commerce/filter-panel';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { TemplateEditorDialog } from '@/components/templates/template-editor-dialog';
import { TemplateTimeline } from '@/components/templates/template-timeline';
import { TemplateAnalyticsDialog } from '@/components/analytics/templates/template-analytics-dialog';
import { TemplateLibraryDialog } from '@/components/templates/template-library-dialog';
import { TemplateAiDialog } from '@/components/templates/template-ai-dialog';
import type { TemplateDraftInput } from '@/components/templates/types';
import {
  TEMPLATE_TABS,
  countTemplateTabs,
  emptyTemplateForm,
  filterTemplates,
  formFromTemplate,
  isLocalDraft,
  templateHealth,
  templateOnNumber,
  templateTabOf,
  type TemplateFormData,
  type TemplateHealth,
  type TemplateTab,
} from '@/components/templates/template-manager-helpers';

/** The status pill's colour; its words come from templateStatusConfig. */
const STATUS_TONE: Record<string, PillTone> = {
  APPROVED: 'ok',
  PENDING: 'warn',
  PAUSED: 'warn',
  REJECTED: 'bad',
  DISABLED: 'bad',
  IN_APPEAL: 'accent',
};

const healthDot: Record<TemplateHealth, string> = {
  green: 'bg-emerald-500',
  yellow: 'bg-yellow-500',
  red: 'bg-red-500',
  unknown: 'bg-muted-foreground/50',
};

/** What the editor dialog opens with; `key` remounts it per open. */
interface EditorState {
  key: number;
  initial: TemplateFormData;
  editingId: string | null;
  draftId: string | null;
  /** The submitted template's status; absent for new templates and drafts. */
  editingStatus?: MessageTemplate['status'];
}

/**
 * The shared page header on the Campaigns > Templates tab, the Settings panel header elsewhere.
 * Both have one filled button (Add template) and a "..." menu for everything else.
 */
function HeaderFor({ variant, title, description, action, more }: {
  variant: 'settings' | 'campaigns'; title: string; description?: string; action?: React.ReactNode; more?: PageHeaderAction[];
}) {
  if (variant === 'campaigns') {
    return <PageHeader className="mb-0!" title={title} primaryAction={action} moreActions={more} />;
  }
  return (
    <SettingsPanelHead
      title={title}
      description={description}
      action={action || more?.length ? (
        <div className="flex items-center gap-2">
          {more?.length ? <MoreMenu actions={more} /> : null}
          {action}
        </div>
      ) : undefined}
    />
  );
}

/** Categories a template list can be narrowed to (Meta's ids, stored as-is). */
const CATEGORIES = ['all', 'Marketing', 'Utility', 'Authentication'] as const;
type CategoryFilter = (typeof CATEGORIES)[number];

/**
 * `variant="campaigns"` renders the manager as the Campaigns > Templates tab
 * (the Campaigns header); Settings keeps its panel header.
 */
export function TemplateManager({ variant = 'settings' }: { variant?: 'settings' | 'campaigns' } = {}) {
  const t = useTranslations('Settings.templates');
  const tc = useTranslations('Campaigns');
  // The page is named after its own tab (Broadcasts), not the section (Campaigns).
  const tSection = useTranslations('Sidebar');
  const canSend = useCan('send-messages');
  // Meta's category ids (stored as-is) → display label in the UI language.
  const categoryLabel = (category: string) =>
    t.has(`categoryLabels.${category}`) ? t(`categoryLabels.${category}`) : category;
  const db = createClient();
  const { user, loading: authLoading } = useAuth();
  // Template writes (create, draft, duplicate, delete, sync) are admin-only
  // on the server; hide them for roles that would only get a 403.
  const canEdit = useCan('edit-settings');

  const [loading, setLoading] = useState(true);
  // A failed load shows what happened and Retry, never an empty list.
  const [loadFailed, setLoadFailed] = useState(false);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [tab, setTab] = useState<TemplateTab>('all');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  // Template selected for the confirm-delete dialog. The destructive
  // action goes through this two-step so a slip on the trash icon
  // doesn't take the template off Meta as well as locally.
  const [templateToDelete, setTemplateToDelete] =
    useState<MessageTemplate | null>(null);
  const [historyFor, setHistoryFor] = useState<MessageTemplate | null>(null);
  const [analyticsFor, setAnalyticsFor] = useState<MessageTemplate | null>(null);
  const tAnalytics = useTranslations('Analytics.templates');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiKey, setAiKey] = useState(0);

  // With two or more connected numbers a number picker shows that number's
  // templates (its WABA) and sends sync and new templates to it; it starts on
  // the default number, and "All numbers" lists and syncs every WABA. Delete
  // and edit always use the template's own WABA (the server decides).
  const tn = useTranslations('whatsappNumbers');
  const { numbers } = useWhatsAppNumbers();
  const pickable = pickableNumbers(numbers);
  const [pickedNumber, setPickedNumber] = useState<string | null | undefined>(undefined);
  const numberId = pickable.length > 1
    ? (pickedNumber === undefined ? (pickable.find((n) => n.is_default)?.id ?? null) : pickedNumber)
    : null;
  const numberWaba = numberId ? (pickable.find((n) => n.id === numberId)?.waba_id ?? null) : undefined;
  const onNumber = useMemo(() => templates.filter((tpl) => templateOnNumber(tpl, numberWaba)), [templates, numberWaba]);

  const defaultLanguage = templateLanguageForAppLocale();
  const counts = useMemo(() => countTemplateTabs(onNumber), [onNumber]);
  const visible = useMemo(
    () => filterTemplates(onNumber, tab, query).filter((tpl) => category === 'all' || tpl.category === category),
    [onNumber, tab, query, category],
  );

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      setLoading(false);
      return;
    }
    void fetchTemplates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user?.id]);

  /**
   * Load every template of the active account. The tenant-scoped client
   * limits rows to the account; user_id is only who created a row, so it
   * is not a filter here (templates another admin made belong too).
   */
  async function fetchTemplates(): Promise<MessageTemplate[]> {
    try {
      const { data, error } = await db
        .from('message_templates')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      const rows: MessageTemplate[] = data || [];
      setTemplates(rows);
      setLoadFailed(false);
      return rows;
    } catch (err) {
      console.error('Failed to fetch templates:', err instanceof Error ? err.name : 'unknown');
      setLoadFailed(true);
      return [];
    } finally {
      setLoading(false);
    }
  }

  function openEditor(next: Omit<EditorState, 'key'>) {
    setEditor((prev) => ({ ...next, key: (prev?.key ?? 0) + 1 }));
    setEditorOpen(true);
  }

  function openCreate() {
    openEditor({ initial: emptyTemplateForm(defaultLanguage), editingId: null, draftId: null });
  }

  /** Library / AI drafts prefill a new template; nothing is submitted. */
  function openPrefilled(draft: TemplateDraftInput) {
    openEditor({ initial: formFromTemplate(draft), editingId: null, draftId: null });
  }

  /** A local draft is saved/submitted by id; a submitted template is PATCHed. */
  function openRow(template: MessageTemplate) {
    const local = isLocalDraft(template);
    openEditor({
      initial: formFromTemplate(template),
      editingId: local ? null : template.id,
      draftId: local ? template.id : null,
      editingStatus: local ? undefined : template.status,
    });
  }

  async function handleDuplicate(template: MessageTemplate) {
    if (duplicatingId) return;
    setDuplicatingId(template.id);
    try {
      const res = await authFetch(`/api/whatsapp/templates/${template.id}/duplicate`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.template) {
        throw new Error(data?.error || t('duplicateFailedHttp', { status: res.status }));
      }
      toast.success(t('toastDuplicated', { name: data.template.name }));
      await fetchTemplates();
      openRow(data.template as MessageTemplate);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('duplicateFailedHttp', { status: 0 }));
    } finally {
      setDuplicatingId(null);
    }
  }

  async function handleSyncFromMeta() {
    if (!user) return;
    setSyncing(true);
    try {
      const res = await authFetch('/api/whatsapp/templates/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(numberId ? { whatsapp_config_id: numberId } : {}),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || t('syncFailedHttp', { status: res.status }));
      }
      toast.success(
        t('toastSyncCount', { total: data.total }) +
          (data.inserted || data.updated
            ? t('toastSyncDetails', { inserted: data.inserted, updated: data.updated })
            : ''),
      );
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        const preview = data.errors.slice(0, 3).map(
          (e: { name: string; language: string; message: string }) =>
            `${e.name} (${e.language})`,
        );
        const suffix =
          data.errors.length > 3 ? t('syncMoreSuffix', { count: data.errors.length - 3 }) : '';
        toast.error(t('toastSyncFailed', { preview: preview.join(', ') + suffix }));
      }
      if (data.truncated) {
        // Use error (not warning) so the message survives long
        // enough to read — sonner's `warning` auto-dismisses on
        // the same short timer as `success`.
        toast.error(
          t('toastSyncTruncated'),
          { duration: 10000 },
        );
      }
      await fetchTemplates();
    } catch (err) {
      console.error('Template sync error:', err instanceof Error ? err.name : 'unknown');
      toast.error(err instanceof Error ? err.message : t('toastSyncError'));
    } finally {
      setSyncing(false);
    }
  }

  async function confirmDelete() {
    const target = templateToDelete;
    if (!target || deletingId) return;
    setDeletingId(target.id);
    try {
      // Route handler scopes the Meta delete via hsm_id (so sibling
      // language variants survive) and falls through to remove the
      // local row. Local-only rows skip the Meta call.
      const res = await authFetch(`/api/whatsapp/templates/${target.id}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || t('deleteFailedHttp', { status: res.status }));
      }
      toast.success(t('toastDeleteSuccess'));
      setTemplates((prev) => prev.filter((row) => row.id !== target.id));
      setTemplateToDelete(null);
    } catch (err) {
      console.error('Delete error:', err instanceof Error ? err.name : 'unknown');
      toast.error(err instanceof Error ? err.message : t('toastDeleteError'));
    } finally {
      setDeletingId(null);
    }
  }

  if (loading) {
    return (
      <PageLoading rows={6} />
    );
  }

  const tabLabel: Record<TemplateTab, string> = {
    all: t('tabs.all'),
    approved: t('tabs.approved'),
    pending: t('tabs.pending'),
    rejected: t('tabs.rejected'),
    drafts: t('tabs.drafts'),
    paused: t('tabs.paused'),
  };
  // Status, category and (with two or more numbers) the number sit in one Filters panel; each pick shows as a chip.
  const defaultNumberId = pickable.find((n) => n.is_default)?.id ?? null;
  const pickedRow = pickable.find((n) => n.id === numberId);
  const filterChips: FilterChip[] = [
    tab !== 'all' && { key: 'status', label: tabLabel[tab], clear: () => setTab('all') },
    category !== 'all' && { key: 'category', label: categoryLabel(category), clear: () => setCategory('all') },
    pickable.length > 1 && pickedNumber !== undefined && pickedNumber !== defaultNumberId && {
      key: 'number',
      label: numberId === null ? tn('picker.allNumbers') : pickedRow ? numberOptionLabel(pickedRow, (key, values) => tn(key, values)) : tn('picker.disconnectedNumber'),
      clear: () => setPickedNumber(undefined),
    },
  ].filter((c): c is FilterChip => !!c);
  const clearFilters = () => { setTab('all'); setCategory('all'); setPickedNumber(undefined); };
  const toolbar = (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField ariaLabel={t('searchPlaceholder')} placeholder={t('searchPlaceholder')} value={query} onChange={setQuery}
          className="min-w-0 flex-1 basis-48 pointer-coarse:h-11 sm:max-w-xs" />
        <FiltersPanel count={filterChips.length} onClear={clearFilters}>
          <FilterField label={t('statusFilter')}>
            <OptionSelect aria-label={t('tabsLabel')} value={tab} onValueChange={(v) => setTab(v as TemplateTab)}
              options={TEMPLATE_TABS.map((key) => ({ value: key, label: `${tabLabel[key]} (${counts[key]})` }))} />
          </FilterField>
          <FilterField label={tc('templates.category')}>
            <OptionSelect aria-label={tc('templates.category')} value={category} onValueChange={(v) => setCategory(v as CategoryFilter)}
              options={CATEGORIES.map((c) => ({ value: c, label: c === 'all' ? tc('templates.allCategories') : categoryLabel(c) }))} />
          </FilterField>
          {pickable.length > 1 && (
            <FilterField label={tn('picker.inboxFilter')}>
              <NumberSelect id="template-number" numbers={pickable} value={numberId} onChange={setPickedNumber}
                emptyLabel={tn('picker.allNumbers')} />
            </FilterField>
          )}
        </FiltersPanel>
      </div>
      <FilterChips chips={filterChips} onClearAll={clearFilters} />
    </div>
  );
  const healthLabel: Record<TemplateHealth, string> = {
    green: t('health.green'),
    yellow: t('health.yellow'),
    red: t('health.red'),
    unknown: t('health.unknown'),
  };
  const kindLabel: Record<TemplateKind, string> = {
    standard: t('kinds.standard'),
    carousel: t('kinds.carousel'),
    authentication: t('kinds.authentication'),
    limited_time_offer: t('kinds.limited_time_offer'),
  };

  return (
    <section data-support-area="campaigns.templates" className="animate-in fade-in-50 flex flex-col gap-6 duration-200">
      <HeaderFor
        variant={variant}
        title={variant === 'campaigns' ? tSection('templates') : t('title')}
        description={t('description')}
        action={
          canEdit ? (
            <Button onClick={openCreate}>
              <Plus className="size-4" />
              {t('newTemplate')}
            </Button>
          ) : undefined
        }
        more={canEdit ? [
          {
            label: syncing ? t('syncing') : t('syncFromMeta'),
            icon: RefreshCw,
            onSelect: () => void handleSyncFromMeta(),
            disabled: syncing,
          },
          { label: t('fromLibrary'), icon: BookOpen, onSelect: () => setLibraryOpen(true) },
          {
            label: t('writeWithAi'),
            icon: Sparkles,
            onSelect: () => {
              setAiKey((k) => k + 1);
              setAiOpen(true);
            },
          },
        ] : undefined}
      />

      {loadFailed ? (
        <InlineError
          message={t('toastLoadFailed')}
          onRetry={() => { setLoading(true); void fetchTemplates(); }}
        />
      ) : onNumber.length === 0 ? (
        <>
        {/* Another number may have templates: keep the number filter reachable. */}
        {pickable.length > 1 && toolbar}
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <p className="text-muted-foreground text-sm">{t('noTemplates')}</p>
            <p className="text-muted-foreground text-xs mt-1">
              {t('createFirst')}
            </p>
            {canEdit && (
              <Button variant="outline" className="mt-4" onClick={() => setLibraryOpen(true)} data-testid="templates-empty-library">
                <BookOpen className="size-4" />
                {t('browseLibrary')}
              </Button>
            )}
          </CardContent>
        </Card>
        </>
      ) : (
        <>
          {toolbar}

          {visible.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
                {t('noMatches')}
                <Button variant="outline" size="sm" onClick={() => { setTab('all'); setCategory('all'); setQuery(''); }}>
                  {tc('clearFilters')}
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-4">
              {visible.map((template) => {
                const statusKey = template.status || 'DRAFT';
                const status = templateStatusConfig[statusKey] ?? { label: statusKey };
                const health = templateHealth(template.quality_score);
                const issue = template.rejection_reason || template.submission_error;
                const local = isLocalDraft(template);
                const rowTab = templateTabOf(template.status);
                const canResend = canEdit && !local && (rowTab === 'rejected' || statusKey === 'PAUSED');
                const busy = duplicatingId === template.id || deletingId === template.id;
                // One "..." per card instead of a row of small buttons.
                const rowMenu = (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={tc('actions.moreFor', { name: template.name })}
                          disabled={busy}
                        />
                      }
                    >
                      {busy ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-52">
                      {canEdit && (local || statusKey === 'APPROVED') && (
                        <DropdownMenuItem onClick={() => openRow(template)} title={t('editTitle')}>
                          <Pencil />
                          {t('edit')}
                        </DropdownMenuItem>
                      )}
                      {canResend && (
                        <DropdownMenuItem onClick={() => openRow(template)} title={t('resubmitTitle')}>
                          <RotateCcw />
                          {t('resubmit')}
                        </DropdownMenuItem>
                      )}
                      {canEdit && (
                        <DropdownMenuItem onClick={() => void handleDuplicate(template)} disabled={duplicatingId !== null}>
                          <Copy />
                          {t('duplicate')}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onClick={() => setHistoryFor(template)}>
                        <History />
                        {t('history')}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setAnalyticsFor(template)}>
                        <BarChart3 />
                        {tAnalytics('action')}
                      </DropdownMenuItem>
                      {canEdit && (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => setTemplateToDelete(template)}
                            disabled={deletingId === template.id}
                            title={template.meta_template_id ? t('deleteMetaLocallyTitle') : t('deleteLocallyTitle')}
                          >
                            <Trash2 />
                            {t('delete')}
                          </DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                );
                return (
                  <article key={template.id} className="border-separator bg-grouped-surface flex min-w-0 flex-col overflow-hidden rounded-group border">
                    <div className="flex items-start gap-2 px-4 pt-3.5 pb-3">
                      <div className="min-w-0 flex-1">
                        <h2 className="text-[15px] leading-snug font-semibold [overflow-wrap:anywhere] text-foreground">{template.name}</h2>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground">
                          <span>
                            {[
                              categoryLabel(template.category),
                              template.template_kind && template.template_kind !== 'standard' ? kindLabel[template.template_kind] : null,
                              template.language?.toUpperCase(),
                            ].filter(Boolean).join(' · ')}
                          </span>
                          {!local && (
                            <span className="inline-flex items-center gap-1.5" title={t('qualityScoreTitle')}>
                              <span aria-hidden className={`size-1.5 rounded-full ${healthDot[health]}`} />
                              {t('health.label', { level: healthLabel[health] })}
                            </span>
                          )}
                        </p>
                      </div>
                      <StatusPill tone={STATUS_TONE[statusKey] ?? 'neutral'} className="mt-0.5 shrink-0">{status.label}</StatusPill>
                    </div>
                    {/* The template as the customer sees it, on the phone's chat background. */}
                    <div className={cn('flex max-h-80 min-h-48 flex-1 flex-col overflow-hidden px-4 py-4 [&_p.whitespace-pre-wrap]:line-clamp-6', PHONE_SKIN.whatsapp.wallpaper)}>
                      <div className="my-auto">
                        <TemplatePreview
                          bare
                          template={{ ...(template as unknown as TemplateDraftInput), language: template.language ?? 'en_US' }}
                        />
                      </div>
                    </div>
                    {issue && (
                      // Full text, wraps; also on hover.
                      <div className="flex items-start gap-1.5 bg-red-500/10 px-4 py-2 text-xs text-red-700 dark:text-red-300" title={issue}>
                        <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                        <span className="break-words">
                          <span className="sr-only">{t('issueLabel')}: </span>
                          {issue}
                        </span>
                      </div>
                    )}
                    <div className="border-separator flex items-center justify-between gap-2 border-t px-3 py-2">
                      {statusKey === 'APPROVED' && canSend ? (
                        <Button size="sm" variant="ghost" className="text-primary" render={<Link href={`/broadcasts/new?templateId=${template.id}`} />} nativeButton={false}>
                          <Send />
                          {tc('templates.use')}
                        </Button>
                      ) : statusKey === 'PENDING' && canSend && templateApprovalAutosendPublicEnabled() ? (
                        <Button size="sm" variant="ghost" className="text-primary" render={<Link href={`/broadcasts/new?templateId=${template.id}`} />} nativeButton={false}>
                          <Clock />
                          {tc('templates.sendWhenApproved')}
                        </Button>
                      ) : canEdit && local ? (
                        <Button size="sm" variant="ghost" className="text-primary" onClick={() => openRow(template)}>
                          <Pencil />
                          {t('editDraft')}
                        </Button>
                      ) : <span />}
                      {rowMenu}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {editor && (
        <TemplateEditorDialog
          key={editor.key}
          open={editorOpen}
          onOpenChange={setEditorOpen}
          initial={editor.initial}
          editingId={editor.editingId}
          draftId={editor.draftId}
          editingStatus={editor.editingStatus}
          whatsappConfigId={numberId}
          onRefresh={fetchTemplates}
        />
      )}

      <TemplateLibraryDialog
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        onUse={openPrefilled}
      />

      <TemplateAiDialog
        key={aiKey}
        open={aiOpen}
        onOpenChange={setAiOpen}
        defaultLanguage={defaultLanguage}
        onUse={openPrefilled}
      />

      {analyticsFor && (
        <TemplateAnalyticsDialog
          template={analyticsFor}
          open
          onOpenChange={(open) => {
            if (!open) setAnalyticsFor(null);
          }}
        />
      )}

      <Dialog
        open={historyFor !== null}
        onOpenChange={(open) => {
          if (!open) setHistoryFor(null);
        }}
      >
        <DialogContent className="bg-popover border-border sm:max-w-md max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('historyTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('historyDesc', { name: historyFor?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {historyFor && <TemplateTimeline templateId={historyFor.id} />}
        </DialogContent>
      </Dialog>

      {/* Confirm-delete dialog. Surfacing the meta_template_id case
          separately so users understand a real Meta delete is happening,
          not just a local cleanup. */}
      <Dialog
        open={templateToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setTemplateToDelete(null);
        }}
      >
        <DialogContent className="bg-popover border-border sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('deleteDialogTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {templateToDelete?.meta_template_id
                ? t('deleteMetaDesc', { name: templateToDelete.name })
                : t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setTemplateToDelete(null)}
              disabled={deletingId !== null}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={confirmDelete}
              disabled={deletingId !== null}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deletingId !== null ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('deleting')}
                </>
              ) : (
                t('delete')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

'use client';
import { authFetch } from "@/lib/auth/client";

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AiSparkles } from '@/components/ui/ai-sparkles';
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
  Clock,
  Send,
  BarChart3,
  MoreHorizontal,
  Check,
  Pause,
  PencilLine,
  X,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useFeature } from '@/hooks/use-feature';
import { useCan } from '@/hooks/use-can';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { GroupedList } from '@/components/ui/grouped-list';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { MoreMenu, PageHeader, type PageHeaderAction } from '@/components/ui/page-header';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PILL_TONES, PillTabs, SearchField, type PillTone } from '@/components/broadcasts/campaign-ui';
import { useTranslations } from 'next-intl';
import { Card, CardContent } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { SettingsPanelHead } from './settings-panel-head';
import { TemplatePhonePreview } from '@/components/templates/template-phone-preview';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import type { MessageTemplate, TemplateKind } from '@/types';
import { templateStatusConfig } from '@/lib/template-status';
import { templateLanguageForAppLocale } from '@/lib/whatsapp/template-languages';
import { templateApprovalAutosendPublicEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { cn } from '@/lib/utils';
import { NO_NUMBER, numberOptionLabel, numberSelectOptions, pickableNumbers } from '@/components/settings/numbers/number-select';
import { FilterChips, FilterOptions, FiltersPanel, type FilterChip } from '@/components/commerce/filter-panel';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { TemplateEditorDialog } from '@/components/templates/template-editor-dialog';
import { TemplateTimeline } from '@/components/templates/template-timeline';
import { TemplateAnalyticsDialog } from '@/components/analytics/templates/template-analytics-dialog';
import { TemplateLibraryDialog } from '@/components/templates/template-library-dialog';
import { TemplateAiDialog } from '@/components/templates/template-ai-dialog';
import {
  ArchivedTemplates, TemplateArchivedButton, TemplateBulkBar, TemplateOrganiseBadges, TemplateSelect, useTemplateOrganise,
} from '@/components/templates/template-organise';
import { hasAdvice, TemplateAdvice, UnpauseTemplateButton, useReasonText } from '@/components/templates/template-help';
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

/** Each template's icon says where it stands; its words come from templateStatusConfig. */
const STATUS_LOOK: Record<string, { icon: LucideIcon; tone: PillTone }> = {
  DRAFT: { icon: PencilLine, tone: 'neutral' },
  APPROVED: { icon: Check, tone: 'ok' },
  PENDING: { icon: Clock, tone: 'warn' },
  PAUSED: { icon: Pause, tone: 'warn' },
  REJECTED: { icon: X, tone: 'bad' },
  DISABLED: { icon: X, tone: 'bad' },
  IN_APPEAL: { icon: Clock, tone: 'accent' },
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
  /** Prefilled by the AI writer. */
  fromAi?: boolean;
}

/**
 * The shared page header on the Campaigns > Templates tab, the Settings panel header elsewhere.
 * Both have one filled button (Add template) and a "..." menu for everything else.
 */
function HeaderFor({ variant, title, description, action, more, children }: {
  variant: 'settings' | 'campaigns'; title: string; description?: string; action?: React.ReactNode; more?: PageHeaderAction[];
  /** Campaigns only: the search and filters, on the title's row. */
  children?: React.ReactNode;
}) {
  if (variant === 'campaigns') {
    return <PageHeader className="mb-0!" titleInBar title={title} primaryAction={action} moreActions={more}>{children}</PageHeader>;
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
  const canSendFeature = useFeature('campaigns.send');
  const canSend = useCan('send-messages', 'campaigns') && canSendFeature;
  // Meta's category ids (stored as-is) → display label in the UI language.
  const categoryLabel = (category: string) =>
    t.has(`categoryLabels.${category}`) ? t(`categoryLabels.${category}`) : category;
  const db = createClient();
  const { user, loading: authLoading } = useAuth();
  // Template writes (create, draft, duplicate, delete, sync) are admin-only
  // on the server; hide them for roles that would only get a 403.
  const canEdit = useCan('edit-settings');
  const canSubmit = useFeature('templates.submit');

  const [loading, setLoading] = useState(true);
  // A failed load shows what happened and Retry, never an empty list.
  const [loadFailed, setLoadFailed] = useState(false);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [tab, setTab] = useState<TemplateTab>('all');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  // The template on the phone beside the list; where there is no room for it, a tap opens it in a sheet.
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const detailRef = useRef<HTMLElement>(null);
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

  // Bulk archive, delete and team limits (v3.1-d): renders nothing while the switch is off.
  const organise = useTemplateOrganise(canEdit, fetchTemplates);

  const reasonText = useReasonText();

  function openEditor(next: Omit<EditorState, 'key'>) {
    setEditor((prev) => ({ ...next, key: (prev?.key ?? 0) + 1 }));
    setEditorOpen(true);
  }

  function openCreate() {
    openEditor({ initial: emptyTemplateForm(defaultLanguage), editingId: null, draftId: null });
  }

  /** Library / AI drafts prefill a new template; nothing is submitted. */
  function openPrefilled(draft: TemplateDraftInput, fromAi = false) {
    openEditor({ initial: formFromTemplate(draft), editingId: null, draftId: null, fromAi });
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
  // Category and (with two or more numbers) the number sit in the Filters panel; each pick shows as a chip.
  const defaultNumberId = pickable.find((n) => n.is_default)?.id ?? null;
  const pickedRow = pickable.find((n) => n.id === numberId);
  const filterChips: FilterChip[] = [
    category !== 'all' && { key: 'category', label: categoryLabel(category), clear: () => setCategory('all') },
    pickable.length > 1 && pickedNumber !== undefined && pickedNumber !== defaultNumberId && {
      key: 'number',
      label: numberId === null ? tn('picker.allNumbers') : pickedRow ? numberOptionLabel(pickedRow, (key, values) => tn(key, values)) : tn('picker.disconnectedNumber'),
      clear: () => setPickedNumber(undefined),
    },
  ].filter((c): c is FilterChip => !!c);
  const clearFilters = () => { setCategory('all'); setPickedNumber(undefined); };
  const searchTools = (
    <div className="flex min-w-0 grow items-center gap-2 sm:max-w-sm">
          <SearchField ariaLabel={t('searchPlaceholder')} placeholder={t('searchPlaceholder')} value={query} onChange={setQuery}
            className="min-w-0 flex-1 pointer-coarse:h-11" />
          <FiltersPanel count={filterChips.length} onClear={clearFilters}>
            <FilterOptions label={tc('templates.category')} value={category} onChange={(v) => setCategory(v as CategoryFilter)}
              options={CATEGORIES.map((c) => ({ value: c, label: c === 'all' ? tc('templates.allCategories') : categoryLabel(c) }))} />
            {pickable.length > 1 && (
              <FilterOptions label={tn('picker.inboxFilter')} value={numberId ?? NO_NUMBER} onChange={(v) => setPickedNumber(v === NO_NUMBER ? null : v)}
                options={numberSelectOptions(pickable, numberId, tn('picker.allNumbers'), tn)} />
            )}
          </FiltersPanel>
        </div>
  );
  // On the Campaigns tab the search sits in the page's header row.
  const toolbar = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <PillTabs aria-label={t('tabsLabel')} value={tab} onValueChange={setTab}
            options={TEMPLATE_TABS.map((key) => ({ value: key, label: tabLabel[key], count: counts[key] || undefined }))} />
          {/* The empty view shows its own. */}
          {onNumber.length > 0 && <TemplateArchivedButton organise={organise} />}
        </div>
        {variant === 'settings' && searchTools}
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
    product: t('kinds.product'),
    product_list: t('kinds.product_list'),
    catalog: t('kinds.catalog'),
  };

  /** What a row, its menu and the phone's panel all need to know about one template. */
  const facts = (template: MessageTemplate) => {
    const statusKey = template.status || 'DRAFT';
    const local = isLocalDraft(template);
    return {
      statusKey,
      local,
      status: (templateStatusConfig[statusKey] ?? { label: statusKey }).label,
      look: STATUS_LOOK[statusKey] ?? STATUS_LOOK.DRAFT,
      health: templateHealth(template.quality_score),
      issue: (organise.help && template.rejection_reason ? reasonText(template.rejection_reason) : template.rejection_reason) || template.submission_error,
      canResend: canEdit && canSubmit && !local && (templateTabOf(template.status) === 'rejected' || statusKey === 'PAUSED'),
      about: [
        categoryLabel(template.category),
        template.template_kind && template.template_kind !== 'standard' && template.template_kind !== template.category.toLowerCase() ? kindLabel[template.template_kind] : null,
        template.language?.toUpperCase(),
      ].filter(Boolean).join(' · '),
    };
  };

  /** One "..." per row instead of a row of small buttons. */
  const rowMenu = (template: MessageTemplate) => {
    const { local, statusKey, canResend } = facts(template);
    const busy = duplicatingId === template.id || deletingId === template.id;
    return (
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
          {canEdit && (local || (statusKey === 'APPROVED' && canSubmit)) && (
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
  };

  /** The one thing to do next with a template. */
  const mainAction = (template: MessageTemplate) => {
    const { local, statusKey, canResend } = facts(template);
    if (canSend && statusKey === 'APPROVED') {
      return (
        <Button render={<Link href={`/broadcasts/new?templateId=${template.id}`} />} nativeButton={false}>
          <Send />
          {tc('templates.use')}
        </Button>
      );
    }
    if (canSend && statusKey === 'PENDING' && templateApprovalAutosendPublicEnabled()) {
      return (
        <Button variant="outline" render={<Link href={`/broadcasts/new?templateId=${template.id}`} />} nativeButton={false}>
          <Clock />
          {tc('templates.sendWhenApproved')}
        </Button>
      );
    }
    if (canEdit && local) {
      return (
        <Button variant="outline" onClick={() => { setSheetOpen(false); openRow(template); }}>
          <Pencil />
          {t('editDraft')}
        </Button>
      );
    }
    if (canResend) {
      return (
        <Button variant="outline" onClick={() => { setSheetOpen(false); openRow(template); }} title={t('resubmitTitle')}>
          <RotateCcw />
          {t('resubmit')}
        </Button>
      );
    }
    return null;
  };

  /** The template on a phone, why Meta refused it if it did, and what to do next. */
  const detail = (template: MessageTemplate, inSheet = false) => {
    const { issue, health, local } = facts(template);
    return (
      <>
        <TemplatePhonePreview
          template={{ ...(template as unknown as TemplateDraftInput), language: template.language ?? 'en_US' }}
          // On a short screen the phone gets narrower with its height, so it keeps a phone's shape.
          className={inSheet ? 'max-w-[clamp(228px,calc(47.8dvh-110px),280px)]' : undefined}
        />
        <div className="flex justify-center empty:hidden">{mainAction(template)}</div>
        {organise.unpause && template.status === 'PAUSED' && (
          <div className="flex justify-center"><UnpauseTemplateButton key={template.id} template={template} onChanged={fetchTemplates} /></div>
        )}
        {!local && (
          <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground" title={t('qualityScoreTitle')}>
            <span aria-hidden className={cn('size-1.5 rounded-full', healthDot[health])} />
            {t('health.label', { level: healthLabel[health] })}
          </p>
        )}
        {organise.help && hasAdvice(template) ? <TemplateAdvice template={template} canEdit={canEdit} /> : issue && (
          <p className="flex items-start gap-1.5 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
            <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="sr-only">{t('issueLabel')}: </span>
              {issue}
            </span>
          </p>
        )}
      </>
    );
  };

  const picked = visible.find((tpl) => tpl.id === pickedId) ?? visible[0];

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
            icon: AiSparkles,
            onSelect: () => {
              setAiKey((k) => k + 1);
              setAiOpen(true);
            },
          },
        ] : undefined}
      >
        {!loadFailed && (onNumber.length > 0 || pickable.length > 1) ? searchTools : null}
      </HeaderFor>

      {loadFailed ? (
        <InlineError
          message={t('toastLoadFailed')}
          onRetry={() => { setLoading(true); void fetchTemplates(); }}
        />
      ) : organise.enabled && organise.showArchived ? (
        <ArchivedTemplates organise={organise} />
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
            {organise.archived.length + organise.deleting.length + organise.stalled.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <TemplateArchivedButton organise={organise} />
              </div>
            )}
          </CardContent>
        </Card>
        </>
      ) : (
        <>
          {toolbar}

          <TemplateBulkBar organise={organise} shown={visible} rows={onNumber} />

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
            <div className="@container">
              <div className="grid grid-cols-1 items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_280px] @5xl:gap-9">
                <GroupedList>
                  <ul>
                    {visible.map((template) => {
                      const { status, look, about, health, issue } = facts(template);
                      const StatusIcon = look.icon;
                      const current = template.id === picked?.id;
                      return (
                        <li
                          key={template.id}
                          className={cn(
                            'before:bg-separator relative flex items-center gap-3 px-4 py-3 transition-colors duration-150 before:absolute before:start-16 before:end-0 before:top-0 before:h-px first:before:hidden',
                            current ? '@3xl:bg-primary/[0.07] dark:@3xl:bg-primary/15' : 'hover:bg-foreground/[0.04]',
                          )}
                        >
                          {organise.enabled && <span className="relative z-1 flex shrink-0"><TemplateSelect organise={organise} template={template} /></span>}
                          <span aria-hidden className={cn('grid size-9 shrink-0 place-items-center rounded-full', PILL_TONES[look.tone])}>
                            <StatusIcon className="size-4" />
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col leading-snug">
                            {/* The whole row picks the template (after:inset-0); the menu sits above it. */}
                            <button
                              type="button"
                              aria-current={current || undefined}
                              onClick={() => {
                                setPickedId(template.id);
                                if (!detailRef.current?.getClientRects().length) setSheetOpen(true);
                              }}
                              className="text-start text-[15px] font-medium text-foreground outline-none [overflow-wrap:anywhere] max-sm:truncate max-sm:text-[17px] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                            >
                              {/* A long name breaks after an underscore, not inside a word. */}
                              {template.name.split('_').map((part, i) => <Fragment key={i}>{i > 0 && <>_<wbr /></>}{part}</Fragment>)}
                            </button>
                            <span className="mt-0.5 truncate text-[13px] text-muted-foreground max-sm:text-[15px]">{[status, about].join(' · ')}</span>
                            {issue && <span className="mt-0.5 truncate text-[13px] text-red-700 max-sm:text-[15px] dark:text-red-400" title={issue}>{issue}</span>}
                            <div className="mt-1 flex flex-wrap gap-1 empty:hidden"><TemplateOrganiseBadges organise={organise} template={template} /></div>
                          </div>
                          {health !== 'unknown' && (
                            <span className="hidden shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground sm:inline-flex" title={t('qualityScoreTitle')}>
                              <span aria-hidden className={cn('size-1.5 rounded-full', healthDot[health])} />
                              {t('health.label', { level: healthLabel[health] })}
                            </span>
                          )}
                          <span className="relative z-1 shrink-0">{rowMenu(template)}</span>
                        </li>
                      );
                    })}
                  </ul>
                </GroupedList>
                {picked && (
                  <aside ref={detailRef} aria-label={picked.name} className="sticky -top-5 hidden flex-col gap-4 @3xl:flex">
                    {detail(picked)}
                  </aside>
                )}
              </div>
              {picked && (
                <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
                  <SheetContent side="bottom">
                    <SheetHeader>
                      <SheetTitle className="pe-8 [overflow-wrap:anywhere]">{picked.name}</SheetTitle>
                      <SheetDescription>{[facts(picked).status, facts(picked).about].join(' · ')}</SheetDescription>
                    </SheetHeader>
                    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-4 pb-4">
                      {detail(picked, true)}
                    </div>
                  </SheetContent>
                </Sheet>
              )}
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
          fromAi={editor.fromAi}
          whatsappConfigId={numberId}
          oneTapEnabled={organise.oneTap}
          productsEnabled={organise.products}
          onRefresh={fetchTemplates}
        />
      )}

      <TemplateLibraryDialog
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        onUse={(draft) => openPrefilled(draft)}
      />

      <TemplateAiDialog
        key={aiKey}
        open={aiOpen}
        onOpenChange={setAiOpen}
        defaultLanguage={defaultLanguage}
        onUse={(draft) => openPrefilled(draft, true)}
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
          {historyFor && <TemplateTimeline templateId={historyFor.id} reasonText={organise.help ? reasonText : undefined} />}
        </DialogContent>
      </Dialog>

      {/* Confirm-delete dialog. Surfacing the meta_template_id case
          separately so users understand a real Meta delete is happening,
          not just a local cleanup. */}
      <ConfirmDialog
        open={templateToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setTemplateToDelete(null);
        }}
        title={t('deleteDialogTitle')}
        body={templateToDelete?.meta_template_id
          ? t('deleteMetaDesc', { name: templateToDelete.name })
          : t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
        confirmLabel={t('delete')}
        destructive
        onConfirm={confirmDelete}
      />
    </section>
  );
}

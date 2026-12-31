'use client';

// Knowledge sources for the AI agents (AI page, Knowledge tab; also the setup
// wizard's knowledge step): an optional "Ask the knowledge base" box, type
// chips (All, Websites, Documents, Q&A) with a search, and one grouped list per
// type: each source with its sync progress or problem, size, last update, an
// "In replies" switch and a row menu (view content, edit a Q&A or text source, copy the
// address, sync again, who may see it, delete). Sources are added in a dialog
// (website, sitemap, upload, Q&A or text). Admins change sources; the
// 'ai.knowledge' permission also decides who may change access (server-checked).
// No embeddings key is asked for anywhere: search uses the platform's. "Reindex
// all" is a repair action under the toolbar's More menu (admins).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  BookOpen, Copy, Eye, FileText, Globe, HelpCircle, Loader2, Lock, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Trash2, Users,
} from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { useFeature } from '@/hooks/use-feature';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { AppIcon } from '../kit/app-icon';
import { GROUP_SURFACE, ROW_HAIRLINE } from '../kit/page-kit';
import { AskBox } from './ask-box';
import { SourceDetailDialog, SourceDialog, type SourceDialogState } from './source-dialogs';
import {
  filterSources, isCrawled, isRunning, kindKey, nextAccess, shouldPoll, sourceGroup, sourceReason, SOURCE_GROUPS, syncProgress,
  type AccessPatch, type KnowledgeSourceView, type SourceGroup,
} from './source-view';

export interface KnowledgePanelProps {
  /** Admins may add, re-crawl, edit and delete; everyone else sees the list. */
  canEdit: boolean;
  /** Called after a source is added or removed, e.g. to refresh a setup checklist. */
  onChange?: () => void;
  /**
   * Admins may change who sees each source and whether it grounds customer
   * replies (the server also requires the 'ai.knowledge' permission). Defaults to canEdit.
   */
  canManageAccess?: boolean;
  /** Show the "Ask the knowledge base" box (agents and above). */
  canAsk?: boolean;
  /**
   * A page-level "Add source" request opens the add dialog (a new object each
   * time; `preset` starts a Q&A answer with that question).
   */
  addRequest?: { preset?: string } | null;
}

const POLL_MS = 5_000;
const GROUP_ICON = {
  website: { icon: Globe, tone: 'blue' }, document: { icon: FileText, tone: 'orange' }, qa: { icon: HelpCircle, tone: 'green' },
} as const;
const GROUPS = SOURCE_GROUPS.filter((g) => g !== 'all');

export function KnowledgePanel({ canEdit, onChange, canManageAccess: accessAllowed = canEdit, canAsk = false, addRequest = null }: KnowledgePanelProps) {
  const canManageAccess = useFeature('ai.knowledge') && accessAllowed;
  const t = useTranslations('AiStudio.knowledge');
  const tc = useTranslations('AiStudio.common');
  const tk = useTranslations('AiKnowledgeSources');
  const ta = useTranslations('AiKnowledgeAccess');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const [sources, setSources] = useState<KnowledgeSourceView[]>([]);
  const [loading, setLoading] = useState(true);
  const [group, setGroup] = useState<SourceGroup>('all');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [dialog, setDialog] = useState<SourceDialogState | null>(null);
  const [viewing, setViewing] = useState<KnowledgeSourceView | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeSourceView | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [exactAvailable, setExactAvailable] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await authFetch('/api/ai/knowledge/sources');
      const data = await res.json().catch(() => ({}));
      if (res.ok) { setSources(data.sources ?? []); setExactAvailable(data.exact_answers_available === true); setLoadError(false); }
      else if (!quiet) setLoadError(true);
    } catch {
      if (!quiet) setLoadError(true);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const polling = shouldPoll(sources);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => { void load(true); }, POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  // A page-level "Add source" request opens the dialog once (also when it arrives with the first render).
  const [seenRequest, setSeenRequest] = useState<object | null>(null);
  if (addRequest && seenRequest !== addRequest) {
    setSeenRequest(addRequest);
    if (canEdit) setDialog({ kind: 'add', preset: addRequest.preset });
  }

  const list = useMemo(() => filterSources(sources, group, query), [sources, group, query]);
  const count = (g: SourceGroup) => (g === 'all' ? sources.length : sources.filter((s) => sourceGroup(s) === g).length);
  const replace = (source: KnowledgeSourceView) => setSources((all) => all.map((s) => (s.id === source.id ? source : s)));

  const recrawl = async (source: KnowledgeSourceView) => {
    setPending(source.id);
    try {
      const res = await authFetch(`/api/ai/knowledge/sources/${source.id}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? t('toasts.failed')); return; }
      replace(data.source);
      toast.success(t('toasts.syncing', { title: source.title }));
    } catch {
      toast.error(t('toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  // Repair: re-embeds every document and re-runs every source that is not running (server-queued).
  const reindexAll = async () => {
    setReindexing(true);
    try {
      const res = await authFetch('/api/ai/knowledge/reindex', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) { toast.error(data.error ?? t('toasts.failed')); return; }
      toast.success(t('reindexStarted'));
      void load(true);
    } catch {
      toast.error(t('toasts.failed'));
    } finally {
      setReindexing(false);
    }
  };

  const changeAccess = async (source: KnowledgeSourceView, patch: AccessPatch, message: string) => {
    if (!nextAccess(source, patch)) { toast.error(ta('adminOnlyNotCustomer')); return; }
    setPending(source.id);
    try {
      const res = await authFetch(`/api/ai/knowledge/sources/${source.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(res.status === 403 ? ta('forbidden') : data.error ?? t('toasts.failed')); return; }
      replace(data.source);
      toast.success(message);
    } catch {
      toast.error(t('toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  const remove = async (source: KnowledgeSourceView) => {
    setPending(source.id);
    try {
      const res = await authFetch(`/api/ai/knowledge/sources/${source.id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? t('toasts.failed')); return; }
      setSources((all) => all.filter((s) => s.id !== source.id));
      setDeleting(null);
      toast.success(t('toasts.deleted'));
      onChange?.();
    } catch {
      toast.error(t('toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  // "Edit" reads the stored question and answer (or text) first, then opens the editor.
  const openEdit = async (source: KnowledgeSourceView) => {
    setPending(source.id);
    try {
      const res = await authFetch(`/api/ai/knowledge/sources/${source.id}`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      const content = data.content;
      if (!res.ok || !content || (content.kind === 'text' && content.truncated)) { setViewing(source); return; }
      setDialog(content.kind === 'qa'
        ? { kind: 'edit', source, question: content.question, answer: content.answer }
        : { kind: 'edit', source, title: source.title, content: content.text });
    } catch {
      toast.error(t('toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  const copy = async (source: KnowledgeSourceView) => {
    try {
      await navigator.clipboard.writeText(source.url ?? '');
      toast.success(t('toasts.copied'));
    } catch {
      toast.error(t('toasts.failed'));
    }
  };

  const size = (s: KnowledgeSourceView) => {
    if (!s.pages_indexed) return null;
    if (isCrawled(s.kind)) return t('size.pages', { count: s.pages_indexed });
    if (s.qa || s.kind === 'learning') return t('size.answers', { count: s.pages_indexed });
    return t('size.documents', { count: s.pages_indexed });
  };

  const updated = (s: KnowledgeSourceView) =>
    (s.last_crawled_at ? t('detail.updated', { when: format.relativeTime(new Date(s.last_crawled_at), now) }) : t('never'));

  /** What needs saying about a source: it is syncing, it failed, it is off, or only part of it was read. Nothing while all is well. */
  const status = (s: KnowledgeSourceView) => {
    const progress = syncProgress(s);
    const reason = sourceReason(s.error);
    if (isRunning(s)) {
      return (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-footnote text-muted-foreground">
          <span className="flex items-center gap-1.5"><Loader2 className="size-3.5 animate-spin" aria-hidden />{t(`status.${s.status}`)}</span>
          {progress !== null && (
            <>
              <span className="h-1 w-28 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}
                aria-label={t('progressLabel', { title: s.title })}>
                <i className="block h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${progress}%` }} />
              </span>
              <span className="tabular-nums">{progress}%</span>
            </>
          )}
        </div>
      );
    }
    if (s.status === 'ready' && !reason) return null;
    const failed = s.status === 'failed';
    return (
      <div className="text-footnote text-muted-foreground">
        <span className={cn('font-medium', failed ? 'text-destructive' : reason && 'text-amber-700 dark:text-amber-300')}>
          {s.status === 'ready' ? null : <>{t(`status.${s.status}`)}{reason ? '. ' : null}</>}
          {reason && !failed ? tk(`reasons.${reason}`) : null}
        </span>
        {reason && failed ? tk(`reasons.${reason}`) : null}
        {reason === 'storage_limit' && <>{' '}<Link href="/settings?tab=plan" className="relative z-10 font-medium text-primary underline-offset-4 hover:underline">{tk('upgradeForStorage')}</Link></>}
        {failed && canEdit && (
          <>{' '}<button type="button" disabled={pending === s.id} aria-label={t('syncAgainLabel', { title: s.title })} onClick={() => void recrawl(s)}
            className="relative z-10 rounded-sm font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">{t('menu.tryAgain')}</button></>
        )}
      </div>
    );
  };

  const row = (s: KnowledgeSourceView) => {
    const running = isRunning(s);
    const busy = pending === s.id;
    const count = size(s);
    return (
      <li key={s.id} className={cn(ROW_HAIRLINE, 'flex items-center gap-3 py-2.5 ps-4 pe-1 transition-colors sm:pe-2 duration-150 not-first:before:start-14 hover:bg-muted/50')}>
        <AppIcon {...GROUP_ICON[sourceGroup(s)]} className="max-sm:self-start" />
        <div className="min-w-0 flex-1">
          {/* The whole row opens the source; the switch and menu sit above this layer. */}
          <button type="button" onClick={() => setViewing(s)}
            className="block w-full text-start outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset">
            <strong className="line-clamp-2 text-body font-medium break-words sm:line-clamp-1">{s.title}</strong>
            <small className="flex min-w-0 items-center gap-1.5 text-footnote text-muted-foreground">
              <span className="truncate">{s.url ?? t(`kind.${kindKey(s, exactAvailable)}`)}</span>
              {s.min_role === 'admin' && <span className="flex shrink-0 items-center gap-1"><Lock className="size-3" aria-hidden />{ta('roles.admin')}</span>}
            </small>
          </button>
          {status(s)}
          {!running && <span className="block text-footnote text-muted-foreground md:hidden">{updated(s)}</span>}
        </div>
        <span className="hidden shrink-0 text-end text-footnote text-muted-foreground tabular-nums md:block">
          {!running && <span className="block">{updated(s)}</span>}
          {count && <span className="block">{count}</span>}
        </span>
        <span className="relative z-10 flex w-14 shrink-0 justify-center sm:w-20">
          <Switch checked={s.customer_facing} disabled={!canManageAccess || busy || s.min_role === 'admin'}
            aria-label={t('useInReplies', { title: s.title })}
            onCheckedChange={(v: boolean) => void changeAccess(s, { customer_facing: v }, t(v ? 'toasts.inReplies' : 'toasts.teamOnly', { title: s.title }))} />
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={t('more', { title: s.title })}
            className="relative z-10 -ms-3 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none data-[popup-open]:bg-muted sm:ms-0 sm:size-8">
            <MoreHorizontal className="size-4" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setViewing(s)}><Eye className="size-4" />{t('menu.view')}</DropdownMenuItem>
            {canEdit && s.kind === 'text' && (
              <DropdownMenuItem onClick={() => void openEdit(s)}><Pencil className="size-4" />{s.qa ? t('menu.editAnswer') : t('menu.editText')}</DropdownMenuItem>
            )}
            {s.url && <DropdownMenuItem onClick={() => void copy(s)}><Copy className="size-4" />{t('menu.copy')}</DropdownMenuItem>}
            {canEdit && !running && (
              <DropdownMenuItem disabled={busy} onClick={() => void recrawl(s)}><RefreshCw className="size-4" />{s.status === 'failed' ? t('menu.tryAgain') : t('menu.syncAgain')}</DropdownMenuItem>
            )}
            {canManageAccess && (
              s.min_role === 'admin'
                ? <DropdownMenuItem onClick={() => void changeAccess(s, { min_role: 'agent' }, ta('saved'))}><Users className="size-4" />{t('menu.showAgents')}</DropdownMenuItem>
                : <DropdownMenuItem onClick={() => void changeAccess(s, { min_role: 'admin' }, ta('saved'))}><Lock className="size-4" />{t('menu.adminsOnly')}</DropdownMenuItem>
            )}
            {canEdit && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeleting(s)}><Trash2 className="size-4" />{t('menu.delete')}</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    );
  };

  return (
    <div className="min-w-0 space-y-5">
      {canAsk && <AskBox canWrite={canEdit} onWriteAnswer={(q) => setDialog({ kind: 'add', preset: q })} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          aria-label={t('typeLabel')}
          value={group}
          onValueChange={setGroup}
          options={SOURCE_GROUPS.map((g) => ({ value: g, label: t(`types.${g}`), count: count(g) }))}
        />
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <label className="relative flex min-h-11 min-w-0 flex-1 items-center sm:w-56 sm:flex-none">
            <Search className="pointer-events-none absolute start-3 size-4 text-muted-foreground" aria-hidden />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')}
              className="h-11 w-full rounded-control bg-foreground/[0.06] ps-9 pe-3 text-body outline-none transition-shadow duration-150 placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:h-9" />
          </label>
          {canEdit && <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-9" onClick={() => setDialog({ kind: 'add' })}><Plus aria-hidden />{t('addShort')}</Button>}
          {canEdit && sources.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={t('moreActions')} disabled={reindexing}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground sm:size-9 transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-[popup-open]:bg-muted">
                {reindexing ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <MoreHorizontal className="size-4" aria-hidden />}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => void reindexAll()}><RefreshCw className="size-4" />{t('reindexAll')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {loading ? (
        <PageLoading rows={4} />
      ) : loadError ? (
        <InlineError message={tk('loadFailed')} onRetry={() => void load()} />
      ) : sources.length === 0 ? (
        <EmptyState
          icon={BookOpen}
          title={t('emptyTitle')}
          body={t('emptyBody')}
          action={canEdit ? <Button type="button" variant="outline" onClick={() => setDialog({ kind: 'add' })}><Plus aria-hidden />{t('addFirst')}</Button> : undefined}
        />
      ) : list.length === 0 ? (
        <EmptyState
          icon={Search}
          title={t('noMatchTitle')}
          body={t('noMatchBody')}
          action={<Button type="button" variant="outline" onClick={() => { setGroup('all'); setQuery(''); }}>{t('clearFilters')}</Button>}
        />
      ) : (
        <div className="space-y-6">
          {GROUPS.map((g) => {
            const rows = list.filter((s) => sourceGroup(s) === g);
            if (rows.length === 0) return null;
            return (
              <section key={g} aria-labelledby={`knowledge-${g}`} className="space-y-1.5">
                <div className="flex items-end gap-3 ps-4 pe-1 text-footnote sm:pe-2 font-medium text-muted-foreground">
                  <h3 id={`knowledge-${g}`} className="min-w-0 flex-1 truncate">{t(`types.${g}`)}</h3>
                  <span className="-mx-3 w-20 shrink-0 text-center sm:mx-0" title={t('cols.inRepliesHint')}>{t('cols.inReplies')}</span>
                  <span className="-ms-3 w-11 shrink-0 sm:ms-0 sm:w-8" />
                </div>
                <ul className={cn(GROUP_SURFACE, 'overflow-hidden')}>{rows.map(row)}</ul>
              </section>
            );
          })}
        </div>
      )}

      {dialog && (
        <SourceDialog state={dialog} exactAvailable={exactAvailable} onClose={() => setDialog(null)}
          onSaved={(source, message) => {
            toast.success(message);
            setGroup('all'); setQuery('');
            setSources((all) => (all.some((s) => s.id === source.id) ? all.map((s) => (s.id === source.id ? source : s)) : [source, ...all]));
            void load(true);
            onChange?.();
          }} />
      )}
      {viewing && (
        <SourceDetailDialog source={viewing} canEdit={canEdit} exactAvailable={exactAvailable} onClose={() => setViewing(null)}
          onEdit={(state) => { setViewing(null); setDialog(state); }} />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t('deleteTitle', { title: deleting?.title ?? '' })}
        body={t('deleteBody')}
        cancelLabel={tc('cancel')}
        confirmLabel={t('deleteConfirm')}
        destructive
        onConfirm={async () => { if (deleting) await remove(deleting); }}
      />
    </div>
  );
}

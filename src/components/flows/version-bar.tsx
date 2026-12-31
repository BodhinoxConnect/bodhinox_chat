'use client';

/**
 * Version bar (Phase 12): what is live, whether the draft differs from it,
 * and the lifecycle actions.
 *
 * - Status pill: Draft · Testing (a draft with test numbers) · Live vN · Paused vN · Archived ("Live (republish to
 *   pin)" for an active flow that has no version yet).
 * - "Unpublished changes" when the saved draft differs from the live version.
 * - Publish / Pause / Resume / Archive. Publish sends the hash of the draft
 *   this editor loaded or last saved, so what goes live is exactly the draft
 *   shown (a draft another member saved since is refused and the page
 *   reloads). All of them are disabled while there are unsaved edits, since
 *   they reload the editor. Pause and Archive ask whether to also cancel the
 *   runs in progress (every run of the flow, pinned or not).
 * - A versions drawer: view a version's steps read-only, move waiting runs of
 *   an old version onto the live one, or cancel an old version's runs.
 * - `toolbarExtra`: a slot for tools that sit beside these actions (the dry
 *   run panel).
 *
 * Every action reloads the editor afterwards, so the header and the canvas
 * show the flow as the server now has it.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'next-intl';
import { Archive, Eye, GitBranch, History, Loader2, MoreHorizontal, PauseCircle, PlayCircle, Rocket, RotateCcw, XCircle } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useFeature } from '@/hooks/use-feature';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AutomatedNoticeDialog } from '@/components/messenger/automated-notice';
import { withFirstMessage } from './first-message';
import { EditorMenuGroup, type EditorMenuParts } from './editor-menu-group';
import { resolveFallbackPolicy } from '@/lib/flows/fallback';
import type { FlowChannelScope } from '@/lib/flows/types';
import { authFetch } from '@/lib/auth/client';
import { readableCode } from '@/lib/readable-code';
import { cn } from '@/lib/utils';
import { summarizeNode, type BuilderNode, type NodeType } from './shared';
import { useFlowEditor, type BuilderState } from './flow-editor-state';
import { useTagNames } from './forms/use-pickers';

interface VersionSummary {
  id: string;
  version: number;
  published_at: string;
  published_by_name: string | null;
  node_count: number;
  active_runs: number;
}

interface VersionsResponse {
  versions: VersionSummary[];
  published_version: { id: string; version: number } | null;
  draft_hash: string;
  has_unpublished_changes: boolean;
  /** Every run in progress on the flow, including runs on no version. */
  active_runs?: number;
}

interface VersionSnapshot {
  id: string;
  version: number;
  entry_node_id: string | null;
  /** Sent by GET /api/flows/[id]/versions/[versionId]; Revert puts them back. */
  trigger_type?: BuilderState['trigger_type'];
  trigger_config?: Record<string, unknown>;
  fallback_policy?: Record<string, unknown>;
  nodes: Array<{ node_key: string; node_type: string; config: Record<string, unknown>; position_x?: number; position_y?: number }>;
}

/**
 * Revert offers itself only when a live version exists and the saved draft
 * differs from it. Instagram flows are left out: the version snapshot the
 * API returns has no further triggers, so a revert could not restore them.
 */
export function canRevert(info: Pick<VersionsResponse, 'published_version' | 'has_unpublished_changes'> | null, scope: FlowChannelScope): boolean {
  return !!info?.published_version && info.has_unpublished_changes && scope !== 'instagram';
}

/**
 * The draft with the live version's trigger, first step, fallback and steps
 * put back (an undoable edit; autosave saves it). Name, description, notes and
 * test numbers are the author's and stay.
 */
export function revertedState(state: BuilderState, snapshot: VersionSnapshot): BuilderState {
  return {
    ...state,
    trigger_type: snapshot.trigger_type ?? state.trigger_type,
    trigger_config: snapshot.trigger_config ?? state.trigger_config,
    entry_node_id: snapshot.entry_node_id,
    fallback_policy: snapshot.fallback_policy ? resolveFallbackPolicy(snapshot.fallback_policy) : state.fallback_policy,
    nodes: snapshot.nodes.map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type as NodeType,
      config: n.config,
      ...(typeof n.position_x === 'number' ? { position_x: n.position_x } : {}),
      ...(typeof n.position_y === 'number' ? { position_y: n.position_y } : {}),
    })),
  };
}

type Status = 'draft' | 'active' | 'paused' | 'archived';

/** The header's "Version history" menu item opens this bar's drawer. */
export const OPEN_VERSIONS_EVENT = 'bodhinox:flow-versions-open';

/**
 * Runs in progress on the flow. Archive refuses while any run is in
 * progress, pinned or not (draft test-number runs have no version), so the
 * flow-wide count wins over the per-version sum.
 */
export function totalActiveRuns(info: Pick<VersionsResponse, 'versions' | 'active_runs'> | null): number {
  return info?.active_runs ?? (info?.versions ?? []).reduce((sum, v) => sum + v.active_runs, 0);
}
type Confirm = { kind: 'pause' | 'archive'; cancel: boolean } | null;

/**
 * The ⋮ menu's lifecycle items: whether each shows and is enabled. Pause and
 * Archive reload the editor, so they wait while there are unsaved edits.
 */
export function versionMenu({ status, dirty, busy, versionCount, revertable }: {
  status: Status;
  dirty: boolean;
  busy: boolean;
  versionCount: number;
  revertable: boolean;
}) {
  return {
    versions: { shown: true, disabled: versionCount === 0 },
    revert: { shown: revertable, disabled: busy },
    pause: { shown: status === 'active', disabled: busy || dirty },
    archive: { shown: status !== 'archived', disabled: busy || dirty },
  };
}

/** v2.3-g: whether this is the workspace's first live Messenger flow. Another flow that is or was live means the advice was seen; a list that cannot be read shows it again. */
async function firstMessengerFlow(flowId: string): Promise<boolean> {
  try {
    const res = await authFetch('/api/flows?channel=messenger', { cache: 'no-store' });
    const { flows } = (await res.json()) as { flows?: { id: string; status: string }[] };
    return !flows?.some((flow) => flow.id !== flowId && (flow.status === 'active' || flow.status === 'paused'));
  } catch {
    return true;
  }
}

async function errorOf(res: Response, fallback: string): Promise<string> {
  const json = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof json?.error === 'string' ? json.error : fallback;
}

export function VersionBar({ toolbarExtra, menu: header, statusEl = null }: {
  toolbarExtra?: ReactNode;
  /** The header's status line under the flow's name: Live / Draft and unpublished changes show there instead of as pills here. */
  statusEl?: HTMLElement | null;
  /** The header's ⋮ items by group (Test, the builder switch, Flow, Delete forever); this bar's own join Flow and Danger. */
  menu?: EditorMenuParts;
}) {
  const t = useTranslations('Flows.versions');
  const tCanvas = useTranslations('Flows.canvas');
  const { formatDate } = useWorkspaceTime();
  const askConfirm = useConfirm();
  const canPublish = useFeature('flows.publish');
  const { flow, state, setState, dirty, canActivate, issues, publish: publishDraft, revealNextIssue, channelScope } = useFlowEditor();
  const [info, setInfo] = useState<VersionsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // v2.3-g: Meta's advice before the first Messenger flow goes live; asked once while the editor is open.
  const tNotice = useTranslations('Flows.messenger.notice');
  const [notice, setNotice] = useState<'open' | 'answered' | null>(null);
  const [viewing, setViewing] = useState<VersionSnapshot | null>(null);
  const status = state.status as Status;

  const refresh = useCallback(async () => {
    const res = await authFetch(`/api/flows/${flow.id}/versions`);
    if (res.ok) setInfo((await res.json()) as VersionsResponse);
  }, [flow.id]);

  useEffect(() => {
    const open = () => setDrawerOpen(true);
    window.addEventListener(OPEN_VERSIONS_EVENT, open);
    return () => window.removeEventListener(OPEN_VERSIONS_EVENT, open);
  }, []);

  // Refetch whenever the shared status changes too (the header's Activate
  // publishes a new version without reloading the page).
  useEffect(() => {
    void refresh();
  }, [refresh, state.status]);

  const activeRuns = totalActiveRuns(info);
  const live = info?.published_version ?? null;

  const changeStatus = async (next: Status, extra: Record<string, unknown> = {}) => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next, ...extra }),
      });
      if (!res.ok) {
        toast.error(await errorOf(res, t('actionFailed')));
        await refresh();
        return;
      }
      toast.success(t(`done.${next}`));
      // The header and canvas read the flow from the page load.
      window.location.reload();
    } finally {
      setBusy(false);
    }
  };

  const setLiveLabel = status === 'paused' ? t('resume') : live || status === 'active' ? t('publishNew') : t('publish');
  const publish = async (advised = notice === 'answered') => {
    // Not ready: jump to the next error (its step opens, a toast says what is wrong) instead of publishing.
    if (!canActivate && revealNextIssue()) return;
    // Asked here: a starter's author has no reason to open the trigger, where this warning stands.
    const twice = issues.find((i) => i.code === 'shopifyMessageAlsoOn');
    if (twice && !(await askConfirm({ title: twice.message, confirmLabel: setLiveLabel }))) return;
    // Publish exactly the draft this editor loaded or last saved (its hash),
    // never one re-read just now: another member's save is refused (409).
    setBusy(true);
    try {
      if (channelScope === 'messenger' && !advised && !live && await firstMessengerFlow(flow.id)) {
        setNotice('open');
        return;
      }
      if (await publishDraft()) window.location.reload();
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (path: 'migrate' | 'cancel', body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/runs/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        toast.error(await errorOf(res, t('actionFailed')));
        return;
      }
      const json = (await res.json()) as { migrated?: number; cancelled?: number; left?: Array<{ count: number }> };
      if (path === 'migrate') {
        const left = (json.left ?? []).reduce((sum, l) => sum + l.count, 0);
        toast.success(t('migrated', { migrated: json.migrated ?? 0, left }));
      } else {
        toast.success(t('cancelled', { count: json.cancelled ?? 0 }));
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  // Puts the live version back into the draft (one undo step brings the edits back).
  const revert = async () => {
    if (!live) return;
    if (!(await askConfirm({ title: t('revertTitle', { version: live.version }), body: t('revertBody'), confirmLabel: t('revert') }))) return;
    const res = await authFetch(`/api/flows/${flow.id}/versions/${live.id}`);
    if (!res.ok) {
      toast.error(t('actionFailed'));
      return;
    }
    const snapshot = ((await res.json()) as { version: VersionSnapshot }).version;
    setState((s) => revertedState(s, snapshot), { key: null });
    toast.success(t('reverted', { version: live.version }));
  };

  const view = async (versionId: string) => {
    const res = await authFetch(`/api/flows/${flow.id}/versions/${versionId}`);
    if (!res.ok) {
      toast.error(t('actionFailed'));
      return;
    }
    setViewing(((await res.json()) as { version: VersionSnapshot }).version);
  };

  // `cls`: the pill's colours; `dot`: the dot's colour when it sits in the header's status line.
  const pill = (() => {
    if (status === 'archived') return { label: t('pill.archived'), cls: 'border-border bg-muted/50 text-muted-foreground', dot: 'bg-muted-foreground/60', text: 'text-muted-foreground' };
    if (status === 'paused') return { label: live ? t('pill.paused', { version: live.version }) : t('pill.pausedPlain'), cls: 'border-sky-600/40 bg-sky-500/10 text-sky-700 dark:text-sky-300', dot: 'bg-sky-500', text: 'text-sky-700 dark:text-sky-300' };
    if (status === 'active') return { label: live ? t('pill.live', { version: live.version }) : t('pill.liveUnpinned'), cls: 'border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300', dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300' };
    // AU10: a draft with test numbers (Instagram: usernames) runs for them only.
    const testers = (state.test_numbers ?? []).length + (state.test_usernames ?? []).length;
    if (testers > 0) return { label: t('pill.testing'), cls: 'border-amber-600/40 bg-amber-500/10 text-amber-700 dark:text-amber-300', dot: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-300' };
    return { label: t('pill.draft'), cls: 'border-border bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60', text: 'text-muted-foreground' };
  })();
  const unpublished = !!live && !!info?.has_unpublished_changes;
  // In the header's status line (under the flow's name): quiet dots and words. Without one: pills in this bar.
  const statusView = statusEl ? createPortal(
    <>
      <span className={cn('inline-flex shrink-0 items-center gap-1 whitespace-nowrap', pill.text)}>
        <span aria-hidden className={cn('size-1.5 rounded-full', pill.dot)} />{pill.label}
      </span>
      {unpublished && (
        <>
          <span aria-hidden className="text-muted-foreground/50">·</span>
          <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-amber-700 dark:text-amber-300">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500" /><span>{t('unpublishedChanges')}</span>
          </span>
        </>
      )}
    </>,
    statusEl,
  ) : (
    <>
      <span className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium', pill.cls)}>
        <GitBranch className="h-3 w-3" />
        {pill.label}
      </span>
      {unpublished && (
        <span title={t('unpublishedChanges')} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-amber-600/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
          <span className="sr-only @5xl:not-sr-only">{t('unpublishedChanges')}</span>
        </span>
      )}
    </>
  );

  // publish() saves pending edits first and publishes exactly what was saved, so unsaved edits do not block it.
  // A flow with errors keeps the button: pressing it walks through the errors (revealNextIssue).
  const publishTitle = !canActivate ? t('fixIssues') : undefined;
  const versionCount = info?.versions.length ?? 0;
  const menu = versionMenu({ status, dirty, busy, versionCount, revertable: canRevert(info, channelScope) });
  // Pause and Archive reload the editor afterwards, which would drop unsaved edits.
  const lifecycleTitle = dirty ? t('saveFirst') : undefined;

  // A live flow says "Update live", never "Set live" beside its Live pill; with nothing new to publish it is a quiet outline button.
  const setLiveButton = (
    <Button size="sm" disabled={busy} title={publishTitle} data-ready={canActivate || undefined} onClick={() => void publish()}
      variant={status === 'active' && !dirty && info && !info.has_unpublished_changes ? 'outline' : 'default'}>
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : status === 'paused' ? <PlayCircle className="h-3.5 w-3.5" /> : <Rocket className="h-3.5 w-3.5" />}
      {setLiveLabel}
    </Button>
  );

  return (
    <div data-support-area="automation.flow-builder.header.versions" className="flex items-center gap-1" data-testid="flow-version-bar">
      {statusView}

      <div className="flex items-center gap-1">
        {toolbarExtra}
        {canPublish && setLiveButton}
        {/* ⋮ after Set live, in headed groups: Test, the builder switch, Flow (with versions, revert, pause), Danger (Move to Deleted, Delete forever). */}
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={tCanvas('more')} title={tCanvas('more')} data-testid="editor-more"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
            <MoreHorizontal className="h-4 w-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            {header && (
              <>
                <EditorMenuGroup group="test">{header.test}</EditorMenuGroup>
                <DropdownMenuSeparator />
                {header.view && <>{header.view}<DropdownMenuSeparator /></>}
              </>
            )}
            <EditorMenuGroup group="flow">
            {header?.flow}
            <DropdownMenuItem disabled={menu.versions.disabled} onClick={() => setDrawerOpen(true)}>
              <History className="h-4 w-4" />{t('versionsButton', { count: versionCount })}
            </DropdownMenuItem>
            {menu.revert.shown && (
              <DropdownMenuItem disabled={menu.revert.disabled} onClick={() => void revert()}>
                <RotateCcw className="h-4 w-4" />{t('revertMenu', { version: live?.version ?? 0 })}
              </DropdownMenuItem>
            )}
            {menu.pause.shown && (
              <DropdownMenuItem disabled={menu.pause.disabled} title={lifecycleTitle} onClick={() => setConfirm({ kind: 'pause', cancel: false })}>
                <PauseCircle className="h-4 w-4" />{t('pause')}
              </DropdownMenuItem>
            )}
            </EditorMenuGroup>
            {(menu.archive.shown || header?.bottom) && (
              <>
                <DropdownMenuSeparator />
                <EditorMenuGroup group="danger">
                  {menu.archive.shown && (
                    <DropdownMenuItem disabled={menu.archive.disabled} title={lifecycleTitle} onClick={() => setConfirm({ kind: 'archive', cancel: false })}>
                      <Archive className="h-4 w-4" />{t('moveToDeleted')}
                    </DropdownMenuItem>
                  )}
                  {header?.bottom}
                </EditorMenuGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {notice === 'open' && (
        <AutomatedNoticeDialog open onOpenChange={(open) => { if (!open) setNotice(null); }} addLabel={tNotice('addFirst')} skipLabel={tNotice('liveWithout')}
          onAdd={(text) => {
            setNotice('answered');
            setState((s) => withFirstMessage(s, text), { key: null });
            toast.success(tNotice('added'));
          }}
          onSkip={() => { setNotice('answered'); void publish(true); }} />
      )}

      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{confirm?.kind === 'archive' ? t('archiveTitle') : t('pauseTitle')}</DialogTitle>
            <DialogDescription>{confirm?.kind === 'archive' ? t('archiveBody') : t('pauseBody')}</DialogDescription>
          </DialogHeader>
          {activeRuns > 0 && canPublish && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={confirm?.cancel ?? false}
                onCheckedChange={(checked) => setConfirm((c) => (c ? { ...c, cancel: checked === true } : c))}
              />
              {t('cancelActive', { count: activeRuns })}
            </label>
          )}
          {confirm?.kind === 'archive' && activeRuns > 0 && !confirm.cancel && (
            <p className="text-xs text-muted-foreground">{t('archiveNeedsCancel', { count: activeRuns })}</p>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirm(null)}>{t('back')}</Button>
            <Button
              disabled={busy || dirty || (confirm?.kind === 'archive' && activeRuns > 0 && !confirm.cancel)}
              title={lifecycleTitle}
              onClick={() => {
                if (!confirm) return;
                const next = confirm.kind === 'archive' ? 'archived' : 'paused';
                const cancel = confirm.cancel;
                setConfirm(null);
                void changeStatus(next, cancel ? { cancel_active: true } : {});
              }}
            >
              {confirm?.kind === 'archive' ? t('moveToDeleted') : t('pause')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Sheet open={drawerOpen} onOpenChange={(open) => { setDrawerOpen(open); if (!open) setViewing(null); }}>
        <SheetContent side="right" size="md" className="w-full overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{viewing ? t('viewingTitle', { version: viewing.version }) : t('drawerTitle')}</SheetTitle>
            <SheetDescription>{viewing ? t('viewingHint') : t('drawerHint')}</SheetDescription>
          </SheetHeader>
          {viewing ? (
            <div className="flex flex-col gap-2 px-4 pb-4">
              <Button variant="ghost" size="sm" className="self-start" onClick={() => setViewing(null)}>{t('back')}</Button>
              <VersionSteps version={viewing} />
            </div>
          ) : (
            <ul className="flex flex-col gap-2 px-4 pb-4">
              {(info?.versions ?? []).map((v) => {
                const isLive = v.id === live?.id;
                return (
                  <li key={v.id} className="rounded-lg border border-border bg-card p-3 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">v{v.version}</span>
                      {isLive && (
                        <span className="rounded-full border border-emerald-600/40 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                          {status === 'paused' ? t('pausedTag') : t('liveTag')}
                        </span>
                      )}
                      <span className="ml-auto text-xs text-muted-foreground">{formatDate(v.published_at)}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t('versionMeta', { by: v.published_by_name ?? '—', steps: v.node_count, runs: v.active_runs })}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <Button variant="ghost" size="sm" onClick={() => void view(v.id)}>
                        <Eye className="h-3.5 w-3.5" />
                        {t('view')}
                      </Button>
                      {canPublish && !isLive && live && v.active_runs > 0 && (
                        <Button variant="outline" size="sm" disabled={busy}
                          onClick={() => void runAction('migrate', { from_version_id: v.id })}>
                          {t('migrate', { version: live.version })}
                        </Button>
                      )}
                      {canPublish && !isLive && v.active_runs > 0 && (
                        <Button variant="ghost" size="sm" disabled={busy} className="text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300"
                          onClick={async () => { if (await askConfirm({ title: t('cancelConfirm', { count: v.active_runs, version: v.version }), confirmLabel: t('cancelRuns'), destructive: true })) void runAction('cancel', { version_id: v.id }); }}>
                          <XCircle className="h-3.5 w-3.5" />
                          {t('cancelRuns')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** The steps of one stored version, each with the summary the canvas shows (tags by name). */
export function VersionSteps({ version }: { version: Pick<VersionSnapshot, 'nodes' | 'entry_node_id'> }) {
  const t = useTranslations('Flows.versions');
  const tSummary = useTranslations('Flows.summary');
  const tNodes = useTranslations('Flows.builder.nodes');
  const tagNames = useTagNames();
  return version.nodes.map((node) => {
    const summary = summarizeNode(node as BuilderNode, tSummary, tagNames);
    return (
      <div key={node.node_key} className="rounded-lg border border-border bg-card p-2.5 text-sm">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">{node.node_key}</span>
          <span className="text-xs font-medium">{tNodes.has(`${node.node_type}.label`) ? tNodes(`${node.node_type}.label`) : readableCode(node.node_type)}</span>
          {node.node_key === version.entry_node_id && (
            <span className="rounded bg-primary-soft px-1.5 text-[10px] text-primary">{t('entry')}</span>
          )}
        </div>
        {summary && <p className="mt-1 text-xs text-muted-foreground">{summary}</p>}
      </div>
    );
  });
}

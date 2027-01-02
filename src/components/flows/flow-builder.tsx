'use client';

/**
 * The Simple builder: the flow as three columns.
 *
 *   - Left: "When…" (the triggers), the steps a customer can reach in the
 *     order they are reached, then the steps nothing leads to, and
 *     "+ Add step". Each step row deletes from its hover tool.
 *   - Middle: the selected trigger's or step's settings (the same forms
 *     as the canvas side panel).
 *   - Right (wide screens): the selected step in a phone, run through the
 *     local preview engine from that step. Nothing is sent.
 *
 * Narrow screens stack the list above the editor. Header and validation
 * panel live once in FlowEditorShell so they show in both views.
 *
 * State lives in the shared `useFlowEditor()` context — toggling
 * Canvas ⇄ Simple never loses edits. Only the selection is local; a
 * validator jump (flashKey) selects its step.
 */

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { paletteBlock, useWorkspaceCapabilities } from './palette';
import type { EditorMenuParts } from './editor-menu-group';
import {
  ArrowDown,
  ArrowUp,
  Clock,
  CircleAlert,
  Copy,
  Ellipsis,
  Flag,
  GitBranch,
  LayoutGrid,
  MessageCircleQuestion,
  MessageSquare,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import type { ValidationIssue } from '@/lib/flows/validate';
import { CREATABLE_CHANNEL_SCOPES, type FlowChannelScope } from '@/lib/flows/types';
import type { FlowChannel } from '@/types';
import {
  blurbKey,
  NODE_META,
  NodeIconChip,
  nodeColors,
  slugify,
  summarizeNode,
  type BuilderNode,
  type NodeType,
} from './shared';
import { NodeConfigForm } from './forms/node-config-form';
import { addStepGroups } from './canvas-extras';
import { triggerTitleKey, TriggerForm } from './triggers/trigger-form';
import { addExtraTrigger, addTriggerBlock, MAX_TRIGGERS, removeTrigger, setTriggerConfig, stackTriggers, TriggerPickerDialog, TriggerTypeOptions } from './triggers/trigger-stack';
import { useSharedPostTriggerEnabled, useShareToStoryEnabled } from './triggers/ig-post-picker';
import { applyTriggerType, offeredTriggerTypes } from './triggers/ig-trigger-config';
import { entryLocked } from './nodes/ig-node-config';
import { ToFillNote } from './to-fill-note';
import { IssueLine, shownInPlace } from './validation-panel';
import { commentTriggerOf, uniqueNodeKey, useFlowEditor, type BuilderState } from './flow-editor-state';
import { VersionBar } from './version-bar';
import { splitFlow } from './split-flow';
import { duplicateStep, groupSteps, moveStepDown, moveStepUp, stepMoves } from './basic-steps';
import { PHONE_H, PHONE_W, PhoneThread, useFitScale } from './flow-preview';
import { PHONE_SKIN, PhoneFrame, phoneChannelOf, phoneSubtitleKey } from './phone-frame';
import { useAuth } from '@/hooks/use-auth';
import { startPreview } from '@/lib/flows/preview';
import { useProductCards } from './use-product-cards';
import { smsCampaignsUiEnabled } from '@/lib/sms/config';
import { useTagNames } from './forms/use-pickers';

// ============================================================
// Local state shape — mirrors the DB but the configs are typed
// loosely (Record<string, unknown>) since each node_type carries a
// different shape. The sub-form components narrow as needed.
// ============================================================

// ============================================================
// Root component
// ============================================================

export function FlowBuilder() {
  const t = useTranslations('Flows.builder');
  const {
    flow,
    state,
    setState,
    issues,
    channelScope,
    setChannelScope,
    dirty,
    section,
    nodeTypes,
    extraSteps,
    triggerTypes,
    flashKey,
    flashSeq,
    reveal,
    addNode: addNodeCtx,
    updateNode,
    updateNodeConfig,
    removeNode: removeNodeCtx,
  } = useFlowEditor();

  const tb = useTranslations('Flows.builder.basic');

  // What the middle column edits: the trigger ("When…") or one step.
  // A validator jump (flashKey) selects its step; a deleted step falls
  // back to the trigger.
  const [picked, setPicked] = useState<string | null>(null);
  const [seenFlash, setSeenFlash] = useState(flashSeq);
  if (flashSeq !== seenFlash) {
    setSeenFlash(flashSeq);
    if (flashKey) setPicked(flashKey);
  }
  // Set live on a flow with a trigger error opens the trigger ("When…"); a step error comes through flashKey.
  const [seenReveal, setSeenReveal] = useState(reveal?.seq ?? 0);
  if (reveal && reveal.seq !== seenReveal) {
    setSeenReveal(reveal.seq);
    if (reveal.target === 'trigger') setPicked(null);
  }
  const selected = picked ? state.nodes.find((n) => n.node_key === picked) ?? null : null;

  // The first step added to a flow with no first step becomes it, so it lists under "Steps".
  const addNode = useCallback((type: NodeType) => setPicked(addNodeCtx(type, { asEntry: true })), [addNodeCtx]);
  const removeNode = useCallback((key: string) => {
    removeNodeCtx(key);
    setPicked((current) => (current === key ? null : current));
  }, [removeNodeCtx]);

  // A new selection starts at the top of its settings: the editor column
  // scrolls by itself when the columns sit side by side; stacked (narrow),
  // the page scrolls down to it instead. Not on first render.
  const editorRef = useRef<HTMLDivElement>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    const el = editorRef.current;
    if (firstRender.current || !el) { firstRender.current = false; return; }
    if (getComputedStyle(el).overflowY === 'auto') el.scrollTo?.({ top: 0 });
    else el.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [picked, flashSeq]);

  const { connected: chain, unconnected } = useMemo(() => groupSteps(state.nodes, state.entry_node_id), [state.nodes, state.entry_node_id]);
  const entryIsLocked = entryLocked(commentTriggerOf(state), state.nodes, state.entry_node_id);
  // As on the canvas (ManyChat has no Start step), an older flow's Start step is folded into "When…":
  // it is not listed, the step after it is the first step, and picking a first step moves the Start's arrow.
  const foldedStart = state.nodes.find((n) => n.node_key === state.entry_node_id && n.node_type === 'start') ?? null;
  const connected = foldedStart ? chain.filter((n) => n !== foldedStart) : chain;
  const firstStepKey = foldedStart ? ((foldedStart.config as { next_node_key?: string | null }).next_node_key || null) : state.entry_node_id;
  const setFirstStep = (key: string | null) => {
    if (foldedStart) updateNodeConfig(foldedStart.node_key, { next_node_key: key ?? '' });
    else setState((s) => ({ ...s, entry_node_id: key }));
  };
  const nodeIssues = (key: string) => issues.filter((i) => i.scope === 'node' && i.node_key === key);
  const triggerIssues = issues.filter((i) => i.scope === 'trigger');
  const row = (node: BuilderNode, index?: number) => (
    <StepRow key={node.node_key} node={node} index={index} active={picked === node.node_key} isEntry={firstStepKey === node.node_key}
      hasError={nodeIssues(node.node_key).some((i) => i.severity === 'error')}
      nodes={state.nodes} onJump={setPicked}
      onSelect={() => setPicked(node.node_key)} onRemove={() => removeNode(node.node_key)} t={t} />
  );
  // Move up / down swap a step with its neighbour in a straight line; Duplicate copies it right after itself.
  const moves = selected ? stepMoves(state, selected.node_key) : { up: false, down: false };
  const move = (key: string, direction: 'up' | 'down') => setState((s) => {
    const moved = direction === 'up' ? moveStepUp(s, key) : moveStepDown(s, key);
    return moved ? { ...s, ...moved } : s;
  }, { key: null });
  const duplicate = (key: string) => {
    const copyKey = uniqueNodeKey(key, state.nodes);
    if (!duplicateStep(state, key, copyKey)) return;
    setState((s) => {
      const copied = duplicateStep(s, key, copyKey);
      return copied ? { ...s, ...copied } : s;
    }, { key: null });
    setPicked(copyKey);
    toast.success(tb('stepDuplicated'));
  };
  const position = selected ? connected.indexOf(selected) : -1;

  return (
    // Sized by its own width (the shell's Preview panel can sit beside it), not the window's.
    <div className="@container h-full">
    <div data-support-area="automation.flow-builder.simple" className="flex min-h-full flex-col @3xl:h-full @3xl:flex-row" data-testid="basic-builder">
      {/* Left: the steps, as the customer meets them. */}
      <nav data-support-area="automation.flow-builder.simple.steps" aria-label={tb('stepsNav')} className="border-border bg-card flex shrink-0 flex-col gap-4 border-b p-4 @3xl:w-80 @3xl:overflow-y-auto @3xl:border-r @3xl:border-b-0">
        <StepGroup title={tb('whenCaption')}>
          <button type="button" onClick={() => setPicked(null)} aria-current={selected ? undefined : 'true'}
            className={cn(STEP_ROW, 'w-full text-left', !selected && STEP_ROW_ACTIVE)}>
            <span className="bg-primary-soft text-primary flex h-7 w-7 shrink-0 items-center justify-center rounded-md"><Zap className="h-3.5 w-3.5" /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{t(triggerTitleKey(state.trigger_type, channelScope))}</span>
            </span>
            {triggerIssues.some((i) => i.severity === 'error') && <CircleAlert className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" aria-label={tb('hasErrors')} />}
          </button>
        </StepGroup>
        <StepGroup title={tb('thenCaption', { count: connected.length })}>
          {connected.length ? connected.map((node, i) => row(node, i + 1)) : <p className="text-muted-foreground px-1 text-xs">{tb('connectedEmpty')}</p>}
        </StepGroup>
        {unconnected.length > 0 && (
          <StepGroup title={tb('unconnected', { count: unconnected.length })} hint={tb('unconnectedHint')}>
            {unconnected.map((node) => row(node))}
          </StepGroup>
        )}
        <AddNodeButton types={nodeTypes} onAdd={addNode} t={t} />
      </nav>

      {/* Middle: the selected trigger's or step's settings. */}
      <div data-support-area="automation.flow-builder.simple.editor" ref={editorRef} className="soft-fields min-w-0 flex-1 scroll-mt-2 @3xl:overflow-y-auto">
        <div className="mx-auto flex max-w-xl flex-col gap-5 px-5 py-6">
          {selected ? (
            <StepEditor
              // By position, not key: renaming the key keeps the form (and its open sections).
              key={state.nodes.indexOf(selected)}
              node={selected}
              allNodes={state.nodes}
              isEntry={firstStepKey === selected.node_key}
              isFlashed={flashKey === selected.node_key}
              issues={nodeIssues(selected.node_key)}
              onUpdate={(patch) => {
                // A key another step already has would make two steps one; keep the old key.
                if (patch.node_key && patch.node_key !== selected.node_key && state.nodes.some((n) => n.node_key === patch.node_key)) return;
                updateNode(selected.node_key, patch);
                // Renaming the key keeps the step selected.
                if (patch.node_key) setPicked(patch.node_key);
              }}
              onUpdateConfig={(patch) => updateNodeConfig(selected.node_key, patch)}
              onRemove={() => removeNode(selected.node_key)}
              onSetEntry={entryIsLocked ? undefined : () => setFirstStep(selected.node_key)}
              position={position >= 0 ? { index: position + 1, total: connected.length } : null}
              // The first step cannot move above a folded Start step.
              canMoveUp={moves.up && !(foldedStart && selected.node_key === firstStepKey)}
              canMoveDown={moves.down}
              onMoveUp={() => move(selected.node_key, 'up')}
              onMoveDown={() => move(selected.node_key, 'down')}
              // The server refuses a new map pin or SMS step while its switch is off (step_not_enabled), and with it the whole draft.
              onDuplicate={selected.node_type === 'start' || selected.node_type === 'ig_private_reply' || (selected.node_type === 'send_location' && !extraSteps) || (selected.node_type === 'send_sms' && !smsCampaignsUiEnabled()) ? undefined : () => duplicate(selected.node_key)}
              t={t}
            />
          ) : (
            <>
              <ChannelScopePanel flowId={flow.id} scope={channelScope} published={!!flow.published_version_id}
                dirty={dirty} section={section} onSaved={setChannelScope} />
              <TriggerPanel state={state} setState={setState} triggerTypes={triggerTypes} triggerIssues={triggerIssues}
                scope={channelScope} t={t} />
              {state.nodes.length === 0 && (
                <div className="border-border bg-card/50 text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm">
                  {t.rich('nodesEmpty', { strong: (chunks) => <strong>{chunks}</strong> })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Right: the selected step as the customer sees it (wide screens). */}
      <StepPhone node={selected} nodes={state.nodes} scope={channelScope} />
    </div>
    </div>
  );
}

const STEP_ROW = 'flex items-center gap-2.5 rounded-xl px-2 py-2 transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary';
// The picked step: a soft grey row, as the Inbox rail picks.
const STEP_ROW_ACTIVE = 'bg-muted hover:bg-muted';

function StepGroup({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-muted-foreground px-1 text-[11px] font-semibold">{title}</h3>
      {hint && <p className="text-muted-foreground px-1 pb-1 text-[11px] leading-snug">{hint}</p>}
      {children}
    </section>
  );
}

/** One step in the list: select it, or delete it from its hover tool. */
/** A message's buttons (or list options) and where each goes, for the steps list. */
function replyPaths(node: BuilderNode): Array<{ title: string; next: string }> {
  const cfg = node.config as { buttons?: Array<{ title?: string; next_node_key?: string }>; sections?: Array<{ rows?: Array<{ title?: string; next_node_key?: string }> }> };
  if (node.node_type === 'send_buttons') return (cfg.buttons ?? []).map((b) => ({ title: b.title ?? '', next: b.next_node_key ?? '' }));
  if (node.node_type === 'send_list') return (cfg.sections ?? []).flatMap((sec) => sec.rows ?? []).map((row) => ({ title: row.title ?? '', next: row.next_node_key ?? '' }));
  return [];
}

function StepRow({ node, nodes, index, active, isEntry, hasError, onSelect, onRemove, onJump, t }: {
  node: BuilderNode;
  /** Every step, to name where each button goes. */
  nodes: BuilderNode[];
  /** Opens the step a button leads to. */
  onJump: (key: string) => void;
  /** Its number in the "Then…" list (absent for a step nothing leads to). */
  index?: number;
  active: boolean;
  isEntry: boolean;
  hasError: boolean;
  onSelect: () => void;
  onRemove: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const tSummary = useTranslations('Flows.summary');
  const tb = useTranslations('Flows.builder.basic');
  const label = t(`nodes.${node.node_type}.label`);
  const summary = summarizeNode(node, tSummary, useTagNames());
  const tc = useTranslations('Flows.builder.composer');
  const paths = replyPaths(node);
  return (
    <div>
    <div className={cn('group relative', STEP_ROW, 'p-0', active && STEP_ROW_ACTIVE)} data-step={node.node_key}>
      <button type="button" onClick={onSelect} aria-current={active ? 'true' : undefined}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-2 text-left focus-visible:outline-2 focus-visible:outline-primary">
        <NodeIconChip type={node.node_type} size={28} iconSize={14} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{label}</span>
            {isEntry && <Badge variant="outline" className="h-4 rounded-full border-transparent bg-emerald-500/15 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300">{t('badgeEntry')}</Badge>}
          </span>
          {summary && <span className="text-muted-foreground block truncate text-xs">{summary}</span>}
        </span>
        {hasError ? <CircleAlert className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" aria-label={tb('hasErrors')} />
          : index !== undefined && <span className="text-muted-foreground shrink-0 text-xs font-semibold tabular-nums" aria-hidden>{index}</span>}
      </button>
      {/* Floats over the row's end on hover or focus, so names keep their full width. Touch
          screens have no hover, so they delete from the editor's footer instead. */}
      <button type="button" onClick={onRemove} aria-label={`${t('removeNode')}: ${label}`} title={t('removeNode')}
        className="bg-card text-muted-foreground pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded-md border border-border p-1.5 opacity-0 shadow-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 hover:text-red-400 focus-visible:opacity-100 [@media(hover:none)]:hidden">
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
    {/* The message's buttons under it, each with where it goes: the conversation's paths at a glance. */}
    {paths.length > 0 && (
      <ul className="mt-0.5 mb-1 ml-[22px] flex flex-col border-l border-border pl-3" data-step-paths="">
        {paths.map((p, i) => {
          const target = p.next ? nodes.find((n) => n.node_key === p.next) : undefined;
          return (
            <li key={i}>
              <button type="button" onClick={() => (target ? onJump(target.node_key) : onSelect())}
                className="hover:bg-muted flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition-colors">
                <span className="text-primary max-w-[45%] shrink-0 truncate font-medium">{p.title || '…'}</span>
                <ChevronRight aria-hidden className="text-muted-foreground size-3 shrink-0 rtl:rotate-180" />
                {target
                  ? <span className="text-muted-foreground min-w-0 truncate">{t(`nodes.${target.node_type}.label`)}</span>
                  : <span className="min-w-0 truncate text-amber-700 dark:text-amber-300">{tc('notConnected')}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    )}
    </div>
  );
}

/**
 * What the selected step sends, in a phone: the preview engine run from
 * that step until it waits for the customer. Local only, never sends.
 */
function StepPhone({ node, nodes, scope }: { node: BuilderNode | null; nodes: BuilderNode[]; scope: FlowChannelScope }) {
  const t = useTranslations('Flows.builder.preview');
  const tb = useTranslations('Flows.builder.basic');
  const { account } = useAuth();
  const productCard = useProductCards(nodes, scope);
  const messages = useMemo(() => (node ? startPreview(nodes, node.node_key, productCard && { productCard }).messages : []), [node, nodes, productCard]);
  const channel = phoneChannelOf(scope);
  const hint = 'm-auto px-4 text-center text-xs ' + PHONE_SKIN[channel].muted;
  const asideRef = useRef<HTMLElement>(null);
  // Like Preview, the whole phone fits the column's height, so nothing scrolls.
  const scale = useFitScale(asideRef, true);
  return (
    <aside data-support-area="automation.flow-builder.simple.phone" ref={asideRef} aria-label={tb('phoneTitle')} className="border-border bg-card-2 hidden min-h-0 shrink-0 flex-col items-center gap-2.5 overflow-hidden border-l px-4 py-4 @6xl:flex @6xl:w-[340px]">
      <p data-fit-reserve className="text-muted-foreground w-[304px] max-w-full shrink-0 px-1 text-[11px] font-semibold">{tb('phoneTitle')}</p>
      {/* The same handset as Preview: fixed colours, so it reads the same in light and dark mode. */}
      <div className="shrink-0" style={scale < 1 ? { width: PHONE_W * scale, height: PHONE_H * scale } : undefined}>
      <div data-testid="step-phone" style={scale < 1 ? { transform: `scale(${scale})`, transformOrigin: 'top left', width: PHONE_W } : undefined}>
        <PhoneFrame channel={channel} title={account?.name || t('phoneBusiness')}
          subtitle={t(phoneSubtitleKey(scope))}>
          {!node ? (
            <p className={hint}>{tb('phonePick')}</p>
          ) : messages.length === 0 ? (
            <p className={hint}>{tb('phoneNothing')}</p>
          ) : (
            <PhoneThread messages={messages} channel={channel} t={t} />
          )}
        </PhoneFrame>
      </div>
      </div>
    </aside>
  );
}

// ============================================================
// Version bar (Phase 12)
// ============================================================

/**
 * What is live, unpublished changes, and Publish / Pause / Resume / Archive
 * with the versions drawer. The dry run opens from the editor header's ⋮ menu.
 */
/** The version bar: Set live and the ⋮ menu; `menu` is the header's ⋮ items by group (Dry run among them). */
export function FlowVersionBar({ menu, statusEl }: { menu?: EditorMenuParts; statusEl?: HTMLElement | null } = {}) {
  return <VersionBar menu={menu} statusEl={statusEl} />;
}

// ============================================================
// Channel ("WhatsApp flow" / "Instagram flow")
// ============================================================

/**
 * Saves `next` through PUT /api/flows/[id]. Resolves null when the server
 * took it, else the server's message ('' when it gave none). A published
 * flow's channel is fixed (409 channel_locked).
 */
export async function persistChannelScope(flowId: string, next: FlowChannelScope): Promise<string | null> {
  try {
    const res = await authFetch(`/api/flows/${encodeURIComponent(flowId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel_scope: next }),
    });
    if (res.ok) return null;
    const json = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return typeof json?.error === 'string' ? json.error : '';
  } catch {
    return '';
  }
}

/**
 * The flow's channel as a read-only chip: a flow belongs to its section. A
 * legacy 'any' flow shows "Both channels" with a split action, and while it
 * was never published it can still be moved to one channel.
 */
function ChannelScopePanel({
  flowId,
  scope,
  published,
  dirty,
  section,
  onSaved,
}: {
  flowId: string;
  scope: FlowChannelScope;
  published: boolean;
  /** Unsaved edits: a split copies the saved draft, so it waits for Save. */
  dirty: boolean;
  section: FlowChannel;
  onSaved: (scope: FlowChannelScope) => void;
}) {
  const t = useTranslations('Flows.channelSection');
  const tChannel = useTranslations('Flows.channel');
  const tHeader = useTranslations('Flows.header');
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  if (scope !== 'any') {
    return (
      <div className="flex items-center gap-2" data-flow-channel={scope}>
        <span className="bg-muted text-foreground inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium">
          <ChannelGlyph channel={scope} />
          {t(({ whatsapp: 'chipWhatsapp', instagram: 'chipInstagram', webchat: 'chipWebchat', messenger: 'chipMessenger' } as const)[scope])}
        </span>
      </div>
    );
  }
  const move = async (next: FlowChannelScope) => {
    if (next === scope) return;
    setSaving(true);
    const error = await persistChannelScope(flowId, next);
    setSaving(false);
    if (error !== null) {
      toast.error(error || tChannel('scopeSaveFailed'));
      return;
    }
    // The editor stays open (unsaved edits are kept); the flow lists under its new section from now on.
    onSaved(next);
  };
  const split = async () => {
    setSaving(true);
    const ids = await splitFlow(flowId);
    setSaving(false);
    if (!ids) {
      toast.error(t('splitFailed'));
      return;
    }
    toast.success(t('splitDone'));
    // Only WhatsApp and Instagram share a legacy flow.
    const open = section === 'instagram' ? 'instagram' : 'whatsapp';
    router.push(channelPath(open, 'flows', ids[open]));
  };
  return (
    <section className="border-border bg-card flex flex-col gap-2 rounded-lg border p-4" data-flow-channel="any">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
          {t('bothChannels')}
        </Badge>
        <p className="text-muted-foreground text-xs">{t('bothChannelsHelp')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={saving || dirty}
          title={dirty ? tHeader('unsavedHint') : undefined} onClick={() => void split()}>
          {t('split')}
        </Button>
        {!published && (
          <>
            <label htmlFor="flow-channel-scope" className="text-muted-foreground text-xs">
              {t('moveTo')}
            </label>
            <Select value={scope} disabled={saving} onValueChange={(v) => void move(v as FlowChannelScope)}>
              <SelectTrigger id="flow-channel-scope" className="bg-muted md:w-48">
                <SelectValue>{tChannel(scope)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(['any', ...CREATABLE_CHANNEL_SCOPES] as FlowChannelScope[]).map((value) => (
                  <SelectItem key={value} value={value}>
                    {tChannel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        )}
      </div>
    </section>
  );
}

// ============================================================
// Keyword trigger input
// ============================================================

// ============================================================
// Trigger panel
// ============================================================

function TriggerPanel({
  state,
  setState,
  triggerTypes,
  triggerIssues,
  scope,
  t,
}: {
  state: BuilderState;
  setState: React.Dispatch<React.SetStateAction<BuilderState>>;
  /** The triggers the flow's channel offers; the current one is kept so the picker can show it. */
  triggerTypes: BuilderState['trigger_type'][];
  triggerIssues: ValidationIssue[];
  scope: FlowChannelScope;
  t: ReturnType<typeof useTranslations>;
}) {
  // The flow runs on Instagram only: the ad trigger describes click-to-Direct ads.
  const instagramOnly = scope === 'instagram';
  // A legacy flow on both channels reads as WhatsApp here.
  const own = scope === 'any' ? 'whatsapp' : scope;
  const shareToStoryOn = useShareToStoryEnabled();
  const sharedPostOn = useSharedPostTriggerEnabled();
  // Share-to-Story (and v2.4-b's shared post) is offered only while its flag is on; a flow that already has it keeps showing it.
  const offered = offeredTriggerTypes(
    triggerTypes.includes(state.trigger_type) ? triggerTypes : [...triggerTypes, state.trigger_type],
    { shareToStoryOn, sharedPostOn }, (trigger) => trigger === state.trigger_type);
  const setConfig = (trigger_config: Record<string, unknown>) => setState((s) => ({ ...s, trigger_config }));
  return (
    <section className="border-border bg-card rounded-lg border p-4">
      <h2 className="text-foreground mb-3 text-sm font-semibold">{t('triggerTitle')}</h2>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="empty:hidden md:col-span-2"><ToFillNote place={{ trigger: 0 }} /></div>
        <div className="md:col-span-2">
          <label className="text-muted-foreground mb-1 block text-xs">
            {t('whenLabel')}
          </label>
          <Select
            value={state.trigger_type}
            // A comment trigger also makes a private reply the first step (applyTriggerType).
            onValueChange={(v) => setState((s) => applyTriggerType(s, v as BuilderState['trigger_type']))}
          >
            <SelectTrigger className="max-w-full bg-muted [&>[data-slot=select-value]]:block [&>[data-slot=select-value]]:min-w-0 [&>[data-slot=select-value]]:truncate">
              <SelectValue>{t(triggerTitleKey(state.trigger_type, own))}</SelectValue>
            </SelectTrigger>
            <SelectContent className="w-auto min-w-(--anchor-width) max-w-[min(24rem,var(--available-width))]">
              <TriggerTypeOptions offered={offered} scope={own} value={state.trigger_type} />
            </SelectContent>
          </Select>
        </div>
        <TriggerForm type={state.trigger_type} config={state.trigger_config} onChange={setConfig}
          instagramOnly={instagramOnly} webchat={scope === 'webchat'} messenger={scope === 'messenger'} shareToStoryOn={shareToStoryOn} />
      </div>
      <ExtraTriggersList state={state} setState={setState} triggerTypes={offered} scope={own}
        instagramOnly={instagramOnly} shareToStoryOn={shareToStoryOn} />
      {triggerIssues.some((i) => !shownInPlace(i)) && (
        <div className="mt-3 flex flex-col gap-1">
          {triggerIssues.filter((i) => !shownInPlace(i)).map((i, ix) => (
            <IssueLine key={ix} issue={i} />
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Stage 5: the flow's further triggers under the primary one (Instagram
 * flows). One is open at a time, so the trigger forms' field ids stay unique.
 */
function ExtraTriggersList({ state, setState, triggerTypes, scope, instagramOnly, shareToStoryOn }: {
  state: BuilderState;
  setState: (updater: (prev: BuilderState) => BuilderState) => void;
  triggerTypes: BuilderState['trigger_type'][];
  scope: FlowChannelScope;
  instagramOnly: boolean;
  shareToStoryOn: boolean;
}) {
  const t = useTranslations('Flows.builder');
  const tm = useTranslations('Flows.multiTrigger');
  const [open, setOpen] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  const triggers = stackTriggers(state);
  const extras = triggers.slice(1);
  const block = addTriggerBlock(scope, state.trigger_type, extras.length);
  if (block === 'onlyInstagram' && !extras.length) return null;
  return (
    <div className="mt-4 flex flex-col gap-2 border-t border-border pt-3">
      {extras.map((trigger, i) => {
        const index = i + 1;
        return (
          <div key={index} className="rounded-md border border-border">
            <div className="flex items-center gap-2 px-3 py-2">
              <button type="button" className="flex-1 text-left text-xs font-medium" aria-expanded={open === index}
                onClick={() => setOpen(open === index ? null : index)}>
                {t(triggerTitleKey(trigger.trigger_type, scope))}
              </button>
              <Button type="button" variant="ghost" size="sm" aria-label={tm('removeTrigger')}
                onClick={() => { setOpen(null); setState((s) => removeTrigger(s, index)); }}
                className="text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300">
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
            <div className="px-3 pb-3 empty:hidden"><ToFillNote place={{ trigger: index }} /></div>
            {open === index && (
              <div className="grid grid-cols-1 gap-3 border-t border-border p-3 md:grid-cols-2">
                <TriggerForm type={trigger.trigger_type} config={trigger.config} instagramOnly={instagramOnly} shareToStoryOn={shareToStoryOn}
                  onChange={(config) => setState((s) => setTriggerConfig(s, index, config))} />
              </div>
            )}
          </div>
        );
      })}
      {block !== 'onlyInstagram' && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={block !== null} onClick={() => setPicking(true)}>
            <Plus className="h-3.5 w-3.5" />{tm('addTrigger')}
          </Button>
          {block && <span className="text-[11px] text-muted-foreground">{tm(block === 'limitReached' ? 'limitReached' : 'notCombinable', { max: MAX_TRIGGERS })}</span>}
        </div>
      )}
      <TriggerPickerDialog open={picking} onOpenChange={setPicking} offered={triggerTypes} scope={scope}
        onPick={(type) => { setState((s) => addExtraTrigger(s, type)); setOpen(extras.length + 1); }} />
    </div>
  );
}

// ============================================================
// Entry-node picker
// ============================================================

// ============================================================
// Step editor — the middle column of the Simple builder
// ============================================================

function StepEditor({
  node,
  allNodes,
  isEntry,
  isFlashed,
  issues,
  onUpdate,
  onUpdateConfig,
  onRemove,
  onSetEntry,
  position,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onDuplicate,
  t,
}: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  isEntry: boolean;
  isFlashed: boolean;
  issues: ValidationIssue[];
  onUpdate: (patch: Partial<BuilderNode>) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  onRemove: () => void;
  /** Absent while the entry is locked (a comment flow starts with its private reply). */
  onSetEntry?: () => void;
  /** "Step 2 of 5" in the Then… list; null for a step nothing leads to. */
  position: { index: number; total: number } | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  /** Absent for a step a flow has only one of (start, private reply), and for a map pin while its switch is off. */
  onDuplicate?: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const tb = useTranslations('Flows.builder.basic');
  const { channelScope } = useFlowEditor();
  const c = nodeColors(node.node_type);
  const tool = 'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40';
  const label = t(`nodes.${node.node_type}.label`);
  // A button or list option without a next step says so on its own row ("Choose what happens next").
  const listed = issues.filter((i) => !shownInPlace(i, node.node_type));
  return (
    <section
      aria-label={t(`nodes.${node.node_type}.label`)}
      data-testid="step-editor"
      className={cn(
        'bg-card relative overflow-hidden rounded-2xl border shadow-sm transition-shadow duration-500',
        issues.some((i) => i.severity === 'error') ? 'border-red-500/40' : isEntry ? 'border-primary/50' : 'border-border',
        isFlashed && 'ring-primary ring-offset-background ring-2 ring-offset-2'
      )}
    >
      <div className="border-border flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3" style={{ background: c.soft }}>
        <NodeIconChip type={node.node_type} size={32} iconSize={16} />
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <span className="truncate" style={{ color: c.text }}>{label}</span>
            {isEntry && (
              <Badge variant="outline" className="rounded-full border-transparent bg-emerald-500/15 text-[10px] text-emerald-700 dark:text-emerald-300">{t('badgeEntry')}</Badge>
            )}
          </h2>
          <p className="text-muted-foreground truncate text-xs">
            {position ? tb('stepOf', { index: position.index, total: position.total }) : t(blurbKey(node.node_type, channelScope))}
          </p>
        </div>
        {/* One menu for the step's tools, as ManyChat's step menu: no raw step key on screen. */}
        <DropdownMenu>
          <DropdownMenuTrigger className={tool} aria-label={tb('stepTools', { step: label })} title={tb('stepTools', { step: label })}>
            <Ellipsis className="h-4 w-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem disabled={!canMoveUp} onClick={onMoveUp}><ArrowUp className="h-3.5 w-3.5" />{tb('moveUp')}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canMoveDown} onClick={onMoveDown}><ArrowDown className="h-3.5 w-3.5" />{tb('moveDown')}</DropdownMenuItem>
            {onDuplicate && <DropdownMenuItem onClick={onDuplicate}><Copy className="h-3.5 w-3.5" />{tb('duplicateStep')}</DropdownMenuItem>}
            {!isEntry && onSetEntry && <DropdownMenuItem onClick={onSetEntry}><Flag className="h-3.5 w-3.5" />{t('setAsEntry')}</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={onRemove}><Trash2 className="h-3.5 w-3.5" />{t('removeNode')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-col gap-3 px-4 py-4">
        <ToFillNote place={{ step: node.node_key }} />
        <NodeConfigWithAdvanced node={node} allNodes={allNodes} onUpdate={onUpdate} onUpdateConfig={onUpdateConfig} t={t} />
        {listed.length > 0 && (
          <div className="flex flex-col gap-1 rounded-md bg-red-500/5 p-2">
            {listed.map((i, ix) => (
              <IssueLine key={ix} issue={i} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// ============================================================
// Per-node-type config form — wraps the extracted dispatcher with
// the list-view's "Show advanced" disclosure (which exposes the
// internal node_key for stable analytics, hidden by default).
// ============================================================

function NodeConfigWithAdvanced({
  node,
  allNodes,
  onUpdate,
  onUpdateConfig,
  t,
}: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  onUpdate: (patch: Partial<BuilderNode>) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  // Timing and the step's key sit behind one "More options", closed unless a timing is already set.
  const [showAdvanced, setShowAdvanced] = useState(() => typeof node.config.delay_seconds === 'number' || node.config.timeout_minutes !== undefined);
  const keyFieldId = useId();
  const tb = useTranslations('Flows.builder.basic');
  const hasReplyIds =
    node.node_type === 'send_buttons' || node.node_type === 'send_list';
  return (
    <div className="flex flex-col gap-3">
      <NodeConfigForm
        node={node}
        allNodes={allNodes}
        showAdvanced={showAdvanced}
        showTiming={showAdvanced}
        onUpdateConfig={onUpdateConfig}
      />
      {showAdvanced && (
        <div>
          <label htmlFor={keyFieldId} className="text-muted-foreground mb-1 block text-xs">
            {t('nodeKeyLabel')}
          </label>
          <Input
            id={keyFieldId}
            value={node.node_key}
            onChange={(e) =>
              onUpdate({ node_key: slugify(e.target.value, node.node_key) })
            }
            className="bg-muted font-mono text-xs"
          />
          {hasReplyIds && (
            <p className="text-muted-foreground mt-1 text-[10px]">
              {t('replyIdsHint')}
            </p>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={() => setShowAdvanced((v) => !v)}
        aria-expanded={showAdvanced}
        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 self-start text-xs"
      >
        {showAdvanced ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        {showAdvanced ? tb('fewerOptions') : tb('moreOptions')}
      </button>
    </div>
  );
}

// ============================================================
// Add-node menu
// ============================================================

/** The four steps most flows are made of; everything else is under "More steps". */
const QUICK_STEPS = [
  { type: 'send_message', icon: MessageSquare, key: 'quickMessage' },
  { type: 'collect_input', icon: MessageCircleQuestion, key: 'quickQuestion' },
  { type: 'smart_delay', icon: Clock, key: 'quickWait' },
  { type: 'condition', icon: GitBranch, key: 'quickCondition' },
] as const;

function AddNodeButton({ types, onAdd, t }: { types: NodeType[]; onAdd: (type: NodeType) => void; t: ReturnType<typeof useTranslations> }) {
  // Steps whose provider is not set up are shown disabled with the reason,
  // as in the canvas palette; publish validation enforces the same rule.
  const caps = useWorkspaceCapabilities();
  const tc = useTranslations('Flows.canvas');
  const tb = useTranslations('Flows.builder.basic');
  const { channelScope } = useFlowEditor();
  // The canvas menu's groups: Content (on the flow's channel), AI, Logic, Extras.
  const groups = addStepGroups(types, caps);
  const quick = QUICK_STEPS.filter((q) => types.includes(q.type) && !paletteBlock(q.type, caps));
  return (
    <section className="flex flex-col gap-2" aria-label={t('addNode')}>
      <h3 className="text-muted-foreground px-1 text-[11px] font-semibold">{t('addNode')}</h3>
      <div className="grid grid-cols-2 gap-1.5">
        {quick.map((q) => (
          <button key={q.type} type="button" onClick={() => onAdd(q.type)} data-quick-step={q.type}
            className="border-border bg-card hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-primary flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left text-xs font-medium transition-colors focus-visible:outline-2">
            <q.icon className={cn('h-4 w-4 shrink-0', NODE_META[q.type].color)} />
            <span className="truncate">{tb(q.key)}</span>
          </button>
        ))}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger
          className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex items-center gap-1.5 self-start rounded-md px-2 py-1 text-xs font-medium transition-colors"
          aria-label={tb('moreSteps')}
        >
          <LayoutGrid className="h-3.5 w-3.5" />
          {tb('moreSteps')}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-56 border-border bg-popover">
          {groups.map((group, i) => (
            // A DropdownMenuGroup (base-ui Menu.Group) is REQUIRED here:
            // DropdownMenuLabel is base-ui's Menu.GroupLabel, which throws
            // at render if it can't find a Menu.Group ancestor context.
            <Fragment key={group.group}>
              {i > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-muted-foreground text-[11px] font-semibold">
                  {group.group === 'content' ? tc('groupContentOn', { channel: tc(`summaryChannels.${channelScope}`) }) : tc(`groups.${group.group}`)}
                </DropdownMenuLabel>
                {group.types.map((t_type) => {
                  const meta = NODE_META[t_type];
                  const blocked = paletteBlock(t_type, caps);
                  return (
                    <DropdownMenuItem
                      key={t_type}
                      disabled={!!blocked}
                      title={blocked ? t(`capabilityBlocked.${blocked}`) : undefined}
                      data-blocked={blocked ?? undefined}
                      onClick={() => onAdd(t_type)}
                    >
                      <meta.icon className={cn('h-3.5 w-3.5', meta.color)} />
                      {t(`nodes.${t_type}.label`)}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuGroup>
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </section>
  );
}

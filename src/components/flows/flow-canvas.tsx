'use client';

/**
 * Canvas / mind-map view of a flow. Editable, in parity with the
 * list view for everything except the trigger / header / fallback
 * panels (those are list-only — they don't fit visually inside a
 * node graph and the user can switch to List for them).
 *
 * What this view does:
 *   - Renders every flow_node as a draggable tile, pan + zoom +
 *     minimap. Drag positions persist via the editor context
 *     (writing on dragStop, not every frame).
 *   - Renders edges between nodes, labeled per slot (button title,
 *     "true" / "false", list row title) so a branching flow reads
 *     as a real decision tree.
 *   - Click a node → side-sheet opens with the same per-node form
 *     the list view uses, plus "Set as entry" / "Delete".
 *   - Drag from a source handle on one node to a target handle on
 *     another → wires that slot's `next_node_key`. Per-slot handles
 *     for multi-outgoing types (condition, send_buttons, send_list)
 *     so the user picks which branch they're wiring.
 *   - Backspace / Delete on a selected node → removes it AND clears
 *     every inbound `next_node_key` reference (no dangling arrows).
 *   - Delete on a selected edge, or its × button (shown on hover /
 *     select) → clears just that slot.
 *   - Dropping a handle drag on empty canvas → a small step picker at
 *     the drop point; the picked step is created there and wired.
 *   - Lock toggle → no dragging, connecting, deleting or editing (the
 *     inspector turns read-only); pan + zoom still work.
 *   - "+ Add node" floating button drops a new node at the visible
 *     viewport center.
 *   - Runs dagre auto-layout once on mount for flows whose
 *     `position_x` / `position_y` are all zero (pre-canvas flows
 *     and brand-new flows) — otherwise everything would pile at
 *     the origin.
 *
 * Stage 5 (owner amendments 1 and 3):
 *   - A "When…" start card lists the flow's triggers ("+ New trigger" on
 *     Instagram flows) and its "Then" port connects to the first step.
 *   - Step cards carry a header in their group's colour (Content, AI,
 *     Logic); smart delays show Waiting / Passed counts.
 *   - Clicking a card (or a trigger row) opens its editor in a LEFT side
 *     panel; Escape or a click on the canvas closes it.
 *   - Right-edge tools: the round "+" (grouped add-step menu), Arrange,
 *     Zoom in, Zoom out, Fit. Canvas notes are free text, never run.
 *   - Every edit, drag included, is undoable (flow-editor-state history).
 *
 * On a phone (v2.2-c, FLOW_PHONE_CANVAS_ENABLED; `phone` below): settings and the
 * add-step menu are bottom sheets, exits are tapped instead of dragged, and a step
 * moves by a long press (phone-canvas-ui.tsx). Everything else is the same canvas.
 *
 * The toggle in `flow-editor-shell.tsx` swaps this in for
 * `<FlowBuilder>` on the same page. Both views share the same
 * `BuilderState` via `useFlowEditor()` — toggling never resets
 * unsaved edits, and a drag here updates the same nodes array the
 * list view reads.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  MiniMap,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Connection,
  type EdgeProps,
  type OnConnectEnd,
  type Node as RfNode,
  type Edge as RfEdge,
  type NodeChange,
  type NodeProps,
  type OnNodeDrag,
  type FitViewOptions,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  ChevronLeft, ChevronRight, CircleHelp, Clock, Ellipsis, Flag, Hand, ListOrdered, LayoutGrid, Lock, LockOpen, Map as MapIcon, Maximize, MousePointerClick, Move, Plus, Trash2, Undo2, X, Zap, ZoomIn, ZoomOut,
  Eye, Activity,
} from 'lucide-react';
import { useOpenPreviewAt } from './preview-context';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';

import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';
import { useMatchMedia } from '@/hooks/use-match-media';
import { Button } from '@/components/ui/button';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { useWorkspaceCapabilities } from './palette';
import { canvasNodeDimensions, orderChildrenBySlot } from './canvas-layout';
import {
  applyEdgeConnection,
  deriveCanvasEdges,
  outgoingSlots,
} from '@/lib/flows/edges';
import { autoLayout, shouldAutoLayout } from '@/lib/flows/layout';
import {
  NodeIconChip,
  nodeColors,
  summarizeNode,
  friendlyPlaceholders,
  type BuilderNode,
  type NodeType,
  blurbKey,
} from './shared';
import { commentTriggerOf, useFlowEditor } from './flow-editor-state';
import { NodeConfigForm } from './forms/node-config-form';
import { WINDOW_STEPS } from './forms/message-bubble';
import { ToFillNote } from './to-fill-note';
import { IssueLine, shownInPlace } from './validation-panel';
import type { ValidationIssue } from '@/lib/flows/validate';
import { canRouteInto, entryLocked } from './nodes/ig-node-config';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectTrigger, SelectValue } from '@/components/ui/select';
import { CANVAS_NOTE_LIMITS, type FlowTriggerType } from '@/lib/flows/types';
import {
  AddStepList,
  addNote,
  groupColors,
  groupOf,
  isNoteNodeId,
  NodeStatsLine,
  noteNodeId,
  NoteCard,
  readNotes,
  removeNote,
  STATS_STEPS,
  updateNote,
  useHasStatsSteps,
  useNodeStats,
  WHEN_HANDLE,
  WHEN_NODE_ID,
  WhenCard,
  FirstStepCard,
  FIRST_STEP_NODE_ID,
  type FirstStepData,
  NextStepContext,
  useOutputClick,
  type OpenNextStep,
  type NodeStat,
  type NoteData,
  type WhenData,
} from './canvas-extras';
import {
  addExtraTrigger,
  addTriggerBlock,
  MAX_TRIGGERS,
  removeTrigger,
  setTriggerConfig,
  stackTriggers,
  triggerDetail,
  TriggerPickerDialog,
  TriggerTypeOptions,
} from './triggers/trigger-stack';
import { triggerTitleKey, TriggerForm } from './triggers/trigger-form';
import { applyTriggerType, offeredTriggerTypes } from './triggers/ig-trigger-config';
import { useSharedPostTriggerEnabled, useShareToStoryEnabled } from './triggers/ig-post-picker';
import { useTagNames } from './forms/use-pickers';
import { connectTargets, panForSheet, SHEET_FRACTION } from './phone-canvas';
import { PhoneCanvasContext, PhoneStepSheet, SheetGrabBar, useLongPressDrag, usePhoneCanvas } from './phone-canvas-ui';

// React-Flow node `data` payload — the bits our custom renderer needs.
interface NodeData extends Record<string, unknown> {
  node: BuilderNode;
  isEntry: boolean;
  /** Validator's "look here" pulse — flashes the card border for
   *  ~1.6s. Drives a CSS animation, doesn't change layout. */
  isFlashed: boolean;
  /** Stage 5: Waiting / Passed counts (smart delays), when loaded. */
  stat?: NodeStat | null;
  /** Outputs that lead nowhere yet: each gets a "+" beside its port. */
  open?: string[];
}

const NODE_WIDTH = 280;
/** Room the "When…" card keeps to the left of the first step. */
const WHEN_GAP = 340;
// Best-effort default; actual height varies by summary length but
// dagre needs SOMETHING to compute rank spacing. Underestimating is
// safer than over (tighter layout that still doesn't overlap).
const NODE_HEIGHT = 240;

// ============================================================
// Custom node — one card per flow node, styled to match the list
// view's collapsed card so the two views feel like the same product.
// ============================================================

// Echo the design's green/red branch ports for the condition node's
// true / false slots; every other slot inherits the node's own hue.
// The true/false hues are derived from the start (emerald) and handoff
// (rose) node colors so all branch/port colors stay single-sourced in
// NODE_HUE — a palette tweak there can't leave these stale.
function slotColor(nodeType: NodeType, slotId: string, fallback: string) {
  if (nodeType === 'condition' && slotId === 'true') {
    return nodeColors('start').solid;
  }
  if (nodeType === 'condition' && slotId === 'false') {
    return nodeColors('handoff').solid;
  }
  return fallback;
}

/** Optional ports (edges.ts extraPorts) carry English labels; show them translated. */
const PORT_LABELS: Record<string, string> = { skip: 'ports.skip', exhausted: 'ports.exhausted', timeout: 'ports.timeout', fallback: 'ports.fallback',
  paid: 'ports.paid', expired: 'ports.expired', failed: 'ports.failed', answered: 'ports.answered', handoff: 'ports.handoff',
  // If / else: "Yes" / "No", never the raw true / false.
  true: 'ports.yes', false: 'ports.no' };

/** Deletes a step from its card's trash button; null while the canvas is locked. */
const DeleteStepContext = createContext<((key: string) => void) | null>(null);

function FlowNodeCard({ data, selected, isConnectable }: NodeProps) {
  const t = useTranslations('Flows.builder');
  const { node, isEntry, isFlashed, stat, open = [] } = data as NodeData;
  const openPreviewAt = useOpenPreviewAt();
  const deleteStep = useContext(DeleteStepContext);
  const tCanvas = useTranslations('Flows.canvas');
  const { channelScope, issues } = useFlowEditor();
  // Content steps show the channel they send on as its small logo beside the step's name.
  const channelLabel = groupOf(node.node_type) === 'content' && channelScope !== 'any' ? tCanvas(`summaryChannels.${channelScope}`) : null;
  const c = nodeColors(node.node_type);
  // Problems show as a red (or amber) dot with a count; the panel lists them.
  const mine = issues.filter((i) => i.node_key === node.node_key);
  const errors = mine.filter((i) => i.severity === 'error').length;
  const tSummary = useTranslations('Flows.summary');
  const summary = summarizeNode(node, tSummary, useTagNames());
  const slots = outgoingSlots(node);
  // Start nodes are entry-only; nothing ever targets them, so they
  // don't need an incoming Handle. Every other node type accepts
  // incoming edges (including terminal handoff / end — they're the
  // common targets).
  // A private reply takes incoming edges too, but only from the steps
  // allowed before it (handleConnect checks canRouteInto).
  const hasTarget = node.node_type !== 'start';
  // Single-slot nodes get a single source handle floated on the right
  // edge of the card. Multi-slot nodes (condition, send_buttons,
  // send_list) render slot rows inline so each handle visually sits
  // next to the slot it represents.
  const isMultiSlot = slots.length > 1 || node.node_type === 'send_buttons' || node.node_type === 'send_list';
  const body = typeof node.config.text === 'string' ? friendlyPlaceholders(node.config.text) : typeof node.config.prompt_text === 'string' ? friendlyPlaceholders(node.config.prompt_text) : summary;
  return (
    <div
      style={
        {
          '--nc': c.solid,
          '--nc-soft': c.soft,
          '--nc-ring': c.ring,
          '--nc-text': c.text,
          // Selected: an accent ring and a deeper shadow (the card lifts 2px).
          boxShadow: selected
            ? '0 0 0 3px var(--primary-soft), 0 18px 40px -16px rgb(15 23 42 / 0.35)'
            : undefined,
        } as React.CSSProperties
      }
      className={cn(
        'group/card flow-studio-card bg-card relative w-[280px] rounded-2xl border px-4 pb-3.5 pt-0 text-left transition-[box-shadow,border-color,transform] duration-200',
        selected
          ? '-translate-y-0.5 border-primary'
          : 'border-border/80 hover:border-foreground/20',
        // "Look here" from a problem or a jump: the accent ring, briefly.
        isFlashed && '!border-primary ring-4 ring-primary/25'
      )}
    >
      {mine.length > 0 && (
        <span data-step-problems={mine.length} title={mine.map((i) => i.message).join('\n')}
          className={cn('absolute -top-2 -right-2 z-10 flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold text-white shadow-sm ring-2 ring-[var(--flow-surface)]',
            errors ? 'bg-red-500' : 'bg-amber-500')}>
          {mine.length}
        </span>
      )}
      {hasTarget && (
        <Handle
          type="target"
          position={Position.Left}
          // Handles default to connectable; pass the canvas lock through
          // or a locked canvas still accepts drag / click connections.
          isConnectable={isConnectable}
          className="!bg-card !h-3 !w-3 !border-2 !border-[var(--flow-edge)]"
        />
      )}

      {/* The header: the step's icon in its colour, then its name in plain text. Colour lives in the chip only. */}
      <div className="flex items-center gap-2.5 pt-3.5 pb-0.5" data-step-group={groupOf(node.node_type)}>
        <NodeIconChip
          type={node.node_type}
          size={28}
          iconSize={15}
          className="rounded-lg"
        />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] font-semibold leading-tight text-foreground">
            {t(`nodes.${node.node_type}.label`)}
          </span>
          {channelLabel && channelScope !== 'any' && <ChannelGlyph channel={channelScope} title={channelLabel} className="size-3.5 shrink-0" />}
          </span>
          {/* Under the name: beside it, with the buttons' room kept free, the name was cut to two letters. */}
          {isEntry && <span className="block text-[11px] font-semibold leading-tight text-primary">{t('badgeEntry')}</span>}
        </span>
        {openPreviewAt && (
          // The eye: this step in the phone Preview, starting here. Shown on hover and while selected (always on touch).
          <button type="button" onClick={(event) => { event.stopPropagation(); openPreviewAt(node.node_key); }}
            aria-label={t('previewFromHere')} title={t('previewFromHere')}
            className={cn('nodrag nopan flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[opacity,background-color,color] hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:opacity-100',
              'ml-auto', selected ? 'opacity-100' : 'opacity-0 group-hover/card:opacity-100')}>
            <Eye className="size-4" aria-hidden />
          </button>
        )}
        {deleteStep && (
          // Delete in one click, beside the eye; Undo in the toolbar (or Ctrl+Z) brings it back.
          <button type="button" onClick={(event) => { event.stopPropagation(); deleteStep(node.node_key); }}
            aria-label={t('deleteNode')} title={t('deleteNode')}
            className={cn('nodrag nopan flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[opacity,background-color,color] hover:bg-red-500/10 hover:text-red-600 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:opacity-100 dark:hover:text-red-400',
              !openPreviewAt && 'ml-auto', selected ? 'opacity-100' : 'opacity-0 group-hover/card:opacity-100')}>
            <Trash2 className="size-4" aria-hidden />
          </button>
        )}
      </div>
      {body && (
        <div className="flow-studio-message mt-3 break-words rounded-2xl rounded-tl-md bg-muted px-3 py-2.5 text-xs leading-relaxed text-foreground">
          {typeof node.config.header_text === 'string' && node.config.header_text && <p className="mb-1 whitespace-pre-wrap font-semibold">{node.config.header_text}</p>}
          <p className="line-clamp-5 whitespace-pre-wrap">{body}</p>
          {/* An Instagram product card has no footer; a step copied from WhatsApp may still hold one (backlog 304). */}
          {typeof node.config.footer_text === 'string' && node.config.footer_text && !(channelScope === 'instagram' && node.node_type === 'send_product') && <p className="mt-2 whitespace-pre-wrap text-[10px] text-muted-foreground">{node.config.footer_text}</p>}
        </div>
      )}
      {/* WhatsApp sends a regular message only within 24 hours of the contact's last message; a template goes any time. */}
      {channelScope === 'whatsapp' && WINDOW_STEPS.has(node.node_type) && (
        <p className="mt-2 flex items-center gap-1 text-[10.5px] text-muted-foreground" data-send-window={node.node_type === 'send_template' ? 'outside' : 'within'}>
          <Clock className="size-3" aria-hidden />
          {tCanvas(node.node_type === 'send_template' ? 'cardWindowOutside' : 'cardWindowWithin')}
        </p>
      )}
      {STATS_STEPS.has(node.node_type) && <NodeStatsLine stat={stat} />}

      {isMultiSlot && (
        <div className="mt-1.5 flex flex-col gap-1" data-slot-list>
          {slots.map((slot) => (
            <div
              key={slot.id}
              className="text-primary relative flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-6 py-2 text-[11.5px] font-medium"
            >
              <span className="truncate" title={PORT_LABELS[slot.id] ? t(PORT_LABELS[slot.id]) : slot.label}>
                {PORT_LABELS[slot.id] ? t(PORT_LABELS[slot.id]) : slot.label}
              </span>
              <OutputHandle
                source={node.node_key}
                id={slot.id}
                isConnectable={!!isConnectable}
                style={{
                  borderColor: slotColor(node.node_type, slot.id, c.solid),
                }}
                // Override default absolute positioning so the handle
                // sits flush with the right edge of the card instead
                // of floating at vertical center. The offset matches
                // the card's px-4 + the handle's own radius.
                className="!bg-card !absolute !top-1/2 !right-0 !h-3 !w-3 !-translate-y-1/2 !translate-x-[28px] !transform-none !border-2"
              />
              {open.includes(slot.id) && <NextStepStub source={node.node_key} handle={slot.id} enabled={!!isConnectable} className="left-[calc(100%+28px)]" />}
            </div>
          ))}
        </div>
      )}

      {!isMultiSlot && slots.length === 1 && (
        <div className="text-muted-foreground relative mt-2.5 flex items-center justify-end gap-1.5 text-[10.5px] font-medium" data-next-step>
          {t('nextStep')}
          <OutputHandle
            source={node.node_key}
            id={slots[0].id}
            isConnectable={!!isConnectable}
            style={{ borderColor: c.solid }}
            className="!bg-card !relative !top-auto !right-auto !h-3 !w-3 !translate-x-[15px] !transform-none !border-2"
          />
          {open.includes(slots[0].id) && <NextStepStub source={node.node_key} handle={slots[0].id} enabled={!!isConnectable} className="left-[calc(100%+22px)]" />}
        </div>
      )}
    </div>
  );
}

/** A step's output port: drag to connect, click to open the next-step menu (on a phone only the tap). */
function OutputHandle({ source, id, isConnectable, style, className }: {
  source: string;
  id: string;
  isConnectable: boolean;
  style?: React.CSSProperties;
  className: string;
}) {
  const click = useOutputClick(source, id, isConnectable);
  const phone = usePhoneCanvas();
  return <Handle type="source" id={id} position={Position.Right} isConnectable={isConnectable} isConnectableStart={!phone} style={style} className={className} {...click} />;
}

/**
 * An output that leads nowhere yet: a short dashed line from its port to a round "+", as ManyChat
 * draws it. A click opens the same step menu as clicking the port. Absolutely placed outside the
 * card, so the card's measured size (and the layout) does not change.
 */
function NextStepStub({ source, handle, enabled, className }: { source: string; handle: string; enabled: boolean; className: string }) {
  const t = useTranslations('Flows.builder');
  const click = useOutputClick(source, handle, enabled);
  const phone = usePhoneCanvas();
  if (!enabled || !click.onClick) return null;
  // Dragging from the + draws a line just as dragging from the dot does: the press is handed to the
  // dot's handle, so React Flow runs its own connect (drop on a step to link it, on empty canvas to add one).
  // A click without a drag still opens the step picker.
  const startDrag = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const dot = event.currentTarget.closest('[data-next-stub]')?.parentElement
      ?.querySelector<HTMLElement>(`.react-flow__handle.source[data-handleid="${CSS.escape(handle)}"]`);
    if (!dot) return;
    dot.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: event.clientX, clientY: event.clientY }));
  };
  return (
    <span className={cn('nodrag nopan absolute top-1/2 flex -translate-y-1/2 items-center', className)} data-next-stub={handle}>
      <span aria-hidden className="w-4 border-t-2 border-dashed border-[var(--flow-edge)]" />
      <button type="button" onClick={click.onClick} onMouseDown={phone ? undefined : startDrag} aria-label={t('nextStep')} title={t('nextStep')}
        className={cn('flex items-center justify-center rounded-full border border-dashed border-[var(--flow-edge)] bg-card text-muted-foreground shadow-sm transition-colors hover:border-primary hover:bg-primary-soft hover:text-primary focus-visible:outline-2 focus-visible:outline-primary', phone ? 'size-9' : 'size-6')}>
        <Plus className="size-3.5" />
      </button>
    </span>
  );
}

const NODE_TYPES = { flow: FlowNodeCard, when: WhenCard, note: NoteCard, firstStep: FirstStepCard };

// ============================================================
// Custom edge — the default bezier plus a small × at the midpoint
// while the edge is hovered or selected. The canvas hands it the
// delete action and lock / hover state through context so the edge
// objects themselves stay plain data.
// ============================================================

interface EdgeActions {
  locked: boolean;
  hoveredId: string | null;
  /** The line last clicked: its tools stay until a click elsewhere. */
  pickedId: string | null;
  hover: (id: string | null) => void;
  clearSlot: (source: string, sourceHandle: string) => void;
  /** "+" on a line: pick a step to put between its two ends. */
  insert: (source: string, sourceHandle: string, target: string, clientX: number, clientY: number) => void;
}

/** Every line: a neutral token that flips with the theme (studio.css), 2px, a small closed arrow. */
const EDGE_STYLE = { stroke: 'var(--flow-edge)', strokeWidth: 2 };
const EDGE_MARKER = { type: MarkerType.ArrowClosed, color: 'var(--flow-edge)', width: 14, height: 14 };

const EdgeActionsContext = createContext<EdgeActions | null>(null);

function DeletableEdge({
  id,
  source,
  target,
  sourceHandleId,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  selected,
  label,
  style,
  markerEnd,
  interactionWidth,
  data,
}: EdgeProps) {
  const t = useTranslations('Flows.builder');
  const tc = useTranslations('Flows.canvas');
  const actions = useContext(EdgeActionsContext);
  // Rounded right-angle lines (as n8n and ManyChat draw them), not loose curves.
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const hovered = !!actions && (actions.hoveredId === id || actions.pickedId === id);
  const show = !!actions && !actions.locked && !!sourceHandleId && (selected || hovered);
  // No "+" where a step can't go: the When line of a flow whose first step is fixed (a comment flow's private reply).
  const canInsert = !(data as { noInsert?: boolean } | undefined)?.noInsert;
  // A hovered or selected line takes the accent; the rest stay neutral.
  const lit = selected || hovered;
  const button = 'nodrag nopan pointer-events-auto flex size-6 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm transition-colors focus-visible:outline-2 focus-visible:outline-primary';
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={lit ? { ...style, stroke: 'var(--primary)' } : style}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth ?? 24}
      />
      {(show || (lit && label)) && (
        <EdgeLabelRenderer>
          {/* The button the line belongs to is named beside its port; hovering the line repeats it here. */}
          <div
            onMouseEnter={() => actions?.hover(id)}
            onMouseLeave={() => actions?.hover(null)}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            className="nodrag nopan pointer-events-auto absolute flex items-center gap-1 rounded-full border border-border bg-card/95 p-0.5 shadow-md backdrop-blur"
            data-edge-tools
          >
            {label && <span className="max-w-[10rem] truncate px-2 text-[11px] font-medium text-foreground">{label}</span>}
            {show && actions && (
              <>
                {canInsert && <button type="button" aria-label={tc('insertStep')} title={tc('insertStep')}
                  onClick={(event) => actions.insert(source, sourceHandleId, target, event.clientX, event.clientY)}
                  className={cn(button, 'hover:border-primary hover:text-primary')}>
                  <Plus className="size-3.5" />
                </button>}
                <button type="button" aria-label={t('deleteConnection')} title={t('deleteConnection')}
                  onClick={() => actions.clearSlot(source, sourceHandleId)}
                  className={cn(button, 'hover:border-red-400 hover:text-red-400')}>
                  <X className="size-3.5" />
                </button>
              </>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const EDGE_TYPES = { deletable: DeletableEdge };

// ============================================================
// Root canvas
// ============================================================

/**
 * Outer wrapper provides the React-Flow context to the inner body,
 * so `useReactFlow()` works from anywhere in `FlowCanvasInner`
 * (notably, the pan-to-flash effect). The split is required because
 * useReactFlow() must be called inside a ReactFlowProvider.
 */
export function FlowCanvas({ phone = false }: {
  /** The phone layout: bottom sheets, tap to connect, long press to move. */
  phone?: boolean;
}) {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner phone={phone} />
    </ReactFlowProvider>
  );
}

function FlowCanvasInner({ phone }: { phone: boolean }) {
  // A finger moves a step by a long press, so a swipe over a card still pans; a mouse in a narrow window drags as ever.
  const coarse = useMatchMedia('(pointer: coarse)');
  const touchDrag = phone && coarse;
  const t = useTranslations('Flows.builder');
  const tm = useTranslations('Flows.multiTrigger');
  const tc = useTranslations('Flows.canvas');
  const {
    flow,
    state,
    setState,
    addNode,
    updateNodeConfig,
    updateNodePosition,
    updateNodePositions,
    removeNode,
    flashKey,
    channelScope,
    nodeTypes,
    triggerTypes: allTriggerTypes,
    reveal,
    issues,
  } = useFlowEditor();
  const caps = useWorkspaceCapabilities();
  const reactFlow = useReactFlow();
  const builderNodes = state.nodes;
  const entryNodeId = state.entry_node_id;
  const notes = useMemo(() => readNotes(state.canvas_notes), [state.canvas_notes]);
  const triggers = useMemo(() => stackTriggers(state), [state]);
  // Share-to-Story is offered only while its flag is on (as the list view); a flow that already uses it keeps it.
  const shareToStoryOn = useShareToStoryEnabled();
  const sharedPostOn = useSharedPostTriggerEnabled();
  const triggerTypes = useMemo(() => offeredTriggerTypes(allTriggerTypes, { shareToStoryOn, sharedPostOn },
    (trigger) => triggers.some((x) => x.trigger_type === trigger)),
    [allTriggerTypes, shareToStoryOn, sharedPostOn, triggers]);
  // A comment flow starts with its private reply; that entry cannot be moved (ig-node-config.ts).
  const entryIsLocked = entryLocked(commentTriggerOf(state), state.nodes, entryNodeId);
  // ManyChat has no Start node: the When… card is the start. An older flow that begins with a
  // Start step keeps it in its saved data, but the canvas folds it into the When… card: the card's
  // "Then" leads to the Start step's next step, and changing that arrow changes the Start step.
  const foldedStart = builderNodes.find((n) => n.node_key === entryNodeId && n.node_type === 'start') ?? null;
  const foldedStartNext = foldedStart ? ((foldedStart.config as { next_node_key?: string | null }).next_node_key || null) : null;
  /** The step the When… card leads to on the canvas. */
  const firstStepId = foldedStart ? foldedStartNext : entryNodeId;
  // ManyChat opens a flow at full size on its trigger and first step, not zoomed out to fit
  // everything (Fit in the toolbar still shows the whole flow). Taken once, on the first render.
  const [openOn] = useState(() => [{ id: WHEN_NODE_ID }, { id: firstStepId ?? FIRST_STEP_NODE_ID }]);
  /** Points the When… card at `target` (or nowhere): the Start step's next step, else the flow's entry. */
  const setFirstStep = useCallback((target: string | null) => {
    if (foldedStart) {
      const handle = deriveCanvasEdges([foldedStart]).find((e) => e.source === foldedStart.node_key)?.sourceHandle ?? 'next';
      const patch = applyEdgeConnection(foldedStart, handle, target ?? '');
      if (patch) updateNodeConfig(foldedStart.node_key, patch);
      return;
    }
    if (!entryIsLocked) setState((s) => ({ ...s, entry_node_id: target }), { key: null });
  }, [foldedStart, entryIsLocked, setState, updateNodeConfig]);
  const statsWanted = useHasStatsSteps(builderNodes.map((n) => n.node_type));
  const stats = useNodeStats(flow.id, statsWanted);

  // Side-panel state — which step's (or trigger's) form is open, in the
  // left panel. Canvas-only UI; the list view's analogue is the per-card
  // expanded set in flow-builder.tsx.
  const [selectedNodeKey, setSelectedNodeKeyRaw] = useState<string | null>(null);
  const [pickedTrigger, setSelectedTrigger] = useState<number | null>(null);
  // Undoing an added trigger takes it away while its editor is open: then no trigger is selected.
  const selectedTrigger = pickedTrigger !== null && triggers[pickedTrigger] ? pickedTrigger : null;
  const setSelectedNodeKey = useCallback((key: string | null) => {
    setSelectedNodeKeyRaw(key);
    if (key) setSelectedTrigger(null);
  }, []);
  const openTrigger = useCallback((index: number | null) => {
    setSelectedTrigger(index);
    if (index !== null) setSelectedNodeKeyRaw(null);
  }, []);
  // "Set live" on a flow with errors: open the step (or the trigger) the error is on.
  const [seenReveal, setSeenReveal] = useState(reveal?.seq ?? 0);
  if (reveal && reveal.seq !== seenReveal) {
    setSeenReveal(reveal.seq);
    if (reveal.target === 'node' && reveal.key) {
      setSelectedNodeKeyRaw(reveal.key);
      setSelectedTrigger(null);
    } else if (reveal.target === 'trigger') {
      // What a flow file left open in a further trigger (`extra_triggers.0.config...`) is shown there; every other error is listed at the first one.
      const further = issues.some((i) => i.code === 'toFill' && i.field === reveal.field) ? /^extra_triggers\.(\d+)\./.exec(reveal.field ?? '') : null;
      setSelectedTrigger(further ? Number(further[1]) + 1 : 0);
      setSelectedNodeKeyRaw(null);
    }
  }
  const [summaryOpen, setSummaryOpen] = useState(false);
  // The floating summary card covers the canvas's left edge: fitting the view leaves room for it.
  const summaryFloats = summaryOpen && selectedNodeKey === null && selectedTrigger === null;
  // The step panel floats over the canvas's right side (PANEL_ROOM px): fitting leaves room for it too.
  const panelShown = selectedNodeKey !== null || selectedTrigger !== null;
  const fitPadding = useCallback((base: number): NonNullable<FitViewOptions['padding']> => (phone ? (panelShown ? { top: base, right: base, left: base, bottom: '70%' as const } : base)
    : summaryFloats ? { top: base, right: base, bottom: base, left: '330px' as const }
    : panelShown ? { top: base, right: `${PANEL_ROOM}px` as const, bottom: base, left: base } : base), [phone, summaryFloats, panelShown]);
  const [mapOpen, setMapOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [pickingTrigger, setPickingTrigger] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  // Lock: view-only canvas (pan + zoom still work). Canvas-local, not saved.
  const [locked, setLocked] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const selectNode = useCallback((key: string) => setSelectedNodeKey(key), [setSelectedNodeKey]);
  const selectedNode = useMemo(
    () =>
      selectedNodeKey
        ? (builderNodes.find((n) => n.node_key === selectedNodeKey) ?? null)
        : null,
    [selectedNodeKey, builderNodes]
  );

  const autoLayoutPositions = useMemo(() => {
    const canvasEdges = deriveCanvasEdges(builderNodes);

    return shouldAutoLayout(builderNodes)
      ? orderChildrenBySlot(autoLayout(
          builderNodes.map((n) => ({ id: n.node_key, ...canvasNodeDimensions(n) })),
          canvasEdges.map((e) => ({ source: e.source, target: e.target })),
          { direction: 'LR', rankSep: 100, nodeSep: 70 }
        ), builderNodes, canvasEdges)
      : null;
  }, [builderNodes]);

  // If dagre had to place an all-zero flow, persist the generated
  // positions into editor state once. Otherwise the next drag would
  // save only the dragged node and every other node would fall back
  // to (0,0), which feels like nodes teleporting around the canvas.
  const persistedAutoLayoutRef = useRef(false);
  useEffect(() => {
    if (!autoLayoutPositions || persistedAutoLayoutRef.current) return;
    persistedAutoLayoutRef.current = true;
    updateNodePositions(
      Object.fromEntries(
        [...autoLayoutPositions].map(([key, pos]) => [key, pos])
      )
    );
  }, [autoLayoutPositions, updateNodePositions]);

  const derivedRfNodes = useMemo(() => {
    const linked = new Set(deriveCanvasEdges(builderNodes).map((e) => `${e.source}|${e.sourceHandle}`));
    const nodes: RfNode<NodeData>[] = builderNodes.filter((n) => n.node_key !== foldedStart?.node_key).map((n) => {
      const fallback = autoLayoutPositions?.get(n.node_key);
      return {
        id: n.node_key,
        type: 'flow',
        position: {
          x: fallback?.x ?? n.position_x ?? 0,
          y: fallback?.y ?? n.position_y ?? 0,
        },
        data: {
          node: n,
          isEntry: n.node_key === firstStepId,
          isFlashed: n.node_key === flashKey,
          stat: stats?.[n.node_key] ?? (stats ? { waiting: 0, passed: 0 } : null),
          open: outgoingSlots(n).map((s) => s.id).filter((id) => !linked.has(`${n.node_key}|${id}`)),
        },
      };
    });

    return nodes;
  }, [builderNodes, firstStepId, foldedStart, flashKey, autoLayoutPositions, stats]);

  // The "When…" card sits to the left of the first step (or of the
  // left-most step when no entry is set). It is not saved or dragged.
  const whenPosition = useMemo(() => {
    // A folded Start step: the When… card takes its place.
    if (foldedStart) {
      const at = autoLayoutPositions?.get(foldedStart.node_key);
      return { x: at?.x ?? foldedStart.position_x ?? 0, y: at?.y ?? foldedStart.position_y ?? 0 };
    }
    const entry = derivedRfNodes.find((n) => n.id === entryNodeId);
    if (entry) return { x: entry.position.x - WHEN_GAP, y: entry.position.y };
    if (!derivedRfNodes.length) return { x: 0, y: 0 };
    const left = derivedRfNodes.reduce((a, b) => (b.position.x < a.position.x ? b : a));
    return { x: left.position.x - WHEN_GAP, y: left.position.y };
  }, [derivedRfNodes, entryNodeId, foldedStart, autoLayoutPositions]);

  const addTriggerBlocked = addTriggerBlock(channelScope, state.trigger_type, triggers.length - 1);
  const removeTriggerAt = useCallback((index: number) => {
    setState((s) => removeTrigger(s, index));
    setSelectedTrigger(null);
  }, [setState]);
  const allRfNodes = useMemo(() => {
    const when: RfNode<WhenData> = {
      id: WHEN_NODE_ID,
      type: 'when',
      position: whenPosition,
      draggable: false,
      deletable: false,
      data: {
        triggers,
        scope: channelScope,
        runs: flow.execution_count,
        selected: selectedTrigger,
        locked,
        onSelect: openTrigger,
        onRemove: removeTriggerAt,
        onAdd: () => setPickingTrigger(true),
      },
    };
    const noteNodes: RfNode<NoteData>[] = notes.map((note) => ({
      id: noteNodeId(note.id),
      type: 'note',
      position: { x: note.x, y: note.y },
      data: {
        note,
        locked,
        onText: (text: string) => setState((s) => ({ ...s, canvas_notes: updateNote(readNotes(s.canvas_notes), note.id, { text }) })),
        onRemove: () => setState((s) => ({ ...s, canvas_notes: removeNote(readNotes(s.canvas_notes), note.id) }), { key: null }),
      },
    }));
    // No first step yet: ManyChat's dashed "Choose first step" card, right of the When… card.
    const firstStep: RfNode<FirstStepData>[] = !firstStepId && derivedRfNodes.length === 0 ? [{
      id: FIRST_STEP_NODE_ID, type: 'firstStep', position: { x: whenPosition.x + WHEN_GAP, y: whenPosition.y + 40 },
      draggable: false, deletable: false, selectable: false, data: { locked },
    }] : [];
    return [when, ...firstStep, ...derivedRfNodes, ...noteNodes] as RfNode<NodeData>[];
  }, [whenPosition, triggers, channelScope, flow.execution_count, selectedTrigger, locked, openTrigger, removeTriggerAt, notes, derivedRfNodes, setState, firstStepId]);

  const [rfNodes, setRfNodes] = useState<RfNode<NodeData>[]>(allRfNodes);

  useEffect(() => {
    setRfNodes(allRfNodes);
  }, [allRfNodes]);

  const rfEdges = useMemo(() => {
    const canvasEdges = deriveCanvasEdges(builderNodes);

    // sourceHandle is now wired up — the FlowNodeCard renders a Handle
    // per slot whose id matches the scheme in edges.ts, so React-Flow
    // can hang the arrow off the right place on each card.
    const rfEdges: RfEdge[] = canvasEdges.filter((e) => e.source !== foldedStart?.node_key).map((e) => ({
      id: e.id,
      type: 'deletable',
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle,
      label: PORT_LABELS[e.sourceHandle] ? t(PORT_LABELS[e.sourceHandle]) : e.label,
      // Mode-aware via a CSS token (studio.css) so lines flip with light/dark.
      style: EDGE_STYLE,
      markerEnd: EDGE_MARKER,
    }));

    // "Then": the When… card to the first step.
    if (firstStepId && builderNodes.some((n) => n.node_key === firstStepId)) {
      rfEdges.unshift({
        id: `${WHEN_NODE_ID}->${firstStepId}`,
        type: 'deletable',
        source: WHEN_NODE_ID,
        sourceHandle: WHEN_HANDLE,
        target: firstStepId,
        deletable: !entryIsLocked,
        data: { noInsert: entryIsLocked },
        style: EDGE_STYLE,
        markerEnd: EDGE_MARKER,
      });
    }

    if (!firstStepId && builderNodes.every((n) => n.node_key === foldedStart?.node_key)) {
      // The dashed link to the "Choose first step" card.
      rfEdges.unshift({
        id: `${WHEN_NODE_ID}->${FIRST_STEP_NODE_ID}`, source: WHEN_NODE_ID, sourceHandle: WHEN_HANDLE, target: FIRST_STEP_NODE_ID,
        deletable: false, selectable: false, style: { ...EDGE_STYLE, strokeDasharray: '6 6' },
      });
    }
    return rfEdges;
  }, [builderNodes, t, firstStepId, entryIsLocked, foldedStart]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<RfNode<NodeData>>[]) => {
      setRfNodes((nodes) => applyNodeChanges(changes, nodes));
    },
    []
  );

  // Drag-to-position: React-Flow tracks the visual drag internally and
  // fires this once on release. We write the final coordinate back to
  // the editor context (which flips `dirty`); save then ships the new
  // positions in the existing PUT /api/flows/[id] body (the route
  // already destructures position_x / position_y per migration 010).
  // Writing only on dragStop (not on every position-change tick during
  // the drag) keeps state updates cheap on long drags.
  const commitNodePosition = useCallback(
    (nodeId: string, x: number, y: number) => {
      if (nodeId === WHEN_NODE_ID) return;
      if (isNoteNodeId(nodeId)) {
        const id = nodeId.slice('note:'.length);
        setState((s) => ({ ...s, canvas_notes: updateNote(readNotes(s.canvas_notes), id, { x: Math.round(x), y: Math.round(y) }) }), { key: null });
        return;
      }
      updateNodePosition(nodeId, x, y);
    },
    [updateNodePosition, setState]
  );
  const handleNodeDragStop = useCallback<OnNodeDrag<RfNode<NodeData>>>(
    (_event, node) => commitNodePosition(node.id, node.position.x, node.position.y),
    [commitNodePosition]
  );
  // On a phone the same move, by a long press (React Flow's own drag is off there: nodesDraggable below).
  useLongPressDrag(containerRef, {
    enabled: touchDrag && !locked,
    getNodePosition: (id) => reactFlow.getNode(id)?.position,
    getZoom: () => reactFlow.getZoom(),
    onMove: (id, x, y) => setRfNodes((nodes) => nodes.map((n) => (n.id === id ? { ...n, position: { x, y } } : n))),
    // React Flow sets the `dragging` class for its own drags only; studio.css lifts the card by it.
    onLift: (id) => setRfNodes((nodes) => nodes.map((n) => (n.id === id ? { ...n, className: 'dragging' } : n.className ? { ...n, className: undefined } : n))),
    onDrop: commitNodePosition,
  });

  /** Phone: the step's settings cover the lower part of the canvas, so the step is shown above them. Returns a cancel. */
  const panAboveSheet = useCallback((key: string) => {
    // Two frames: a step that was just added is on the canvas (and measured) by then.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
      const node = reactFlow.getNode(key);
      const rect = containerRef.current?.getBoundingClientRect();
      if (!node || !rect) return;
      const from = reactFlow.flowToScreenPosition(node.position);
      const to = reactFlow.flowToScreenPosition({ x: node.position.x + (node.measured?.width ?? NODE_WIDTH), y: node.position.y + (node.measured?.height ?? NODE_HEIGHT) });
      const by = panForSheet({ left: from.x, top: from.y, right: to.x, bottom: to.y }, rect, SHEET_FRACTION);
      if (!by) return;
      const at = reactFlow.getViewport();
      void reactFlow.setViewport({ ...at, x: at.x + by.dx, y: at.y + by.dy }, { duration: 300 });
    }); });
    return () => cancelAnimationFrame(frame);
  }, [reactFlow]);

  // Pan to the flashed node when the validator panel requests one.
  // Animate over 400ms; landing zoom is whatever the user already has
  // (don't force a zoom reset — that would be jarring mid-edit).
  const flashInSheet = phone && selectedNodeKey === flashKey;
  useEffect(() => {
    if (!flashKey) return;
    // On a phone the step's sheet is open too: the centre would hide the step behind it.
    if (flashInSheet) return panAboveSheet(flashKey);
    const node = builderNodes.find((n) => n.node_key === flashKey);
    if (!node) return;
    const x = (node.position_x ?? 0) + NODE_WIDTH / 2;
    const y = (node.position_y ?? 0) + NODE_HEIGHT / 2;
    reactFlow.setCenter(x, y, {
      zoom: reactFlow.getZoom(),
      duration: 400,
    });
  }, [flashKey, builderNodes, reactFlow, flashInSheet, panAboveSheet]);

  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: RfNode<NodeData>) => {
      // The When… card's rows open their own trigger; a note edits in place.
      if (node.id === WHEN_NODE_ID || isNoteNodeId(node.id)) return;
      selectNode(node.id);
    },
    [selectNode]
  );

  // Drag-to-connect: React-Flow fires onConnect when the user drops a
  // handle drag onto a target handle. We look up the source node,
  // compute the right config patch via applyEdgeConnection (matches
  // the same slot scheme as deriveCanvasEdges), and dispatch via
  // updateNodeConfig. The resulting state change re-derives edges on
  // the next render — no need to maintain a separate edge list.
  const handleConnect = useCallback(
    (connection: Connection) => {
      if (locked) return;
      if (
        !connection.source ||
        !connection.target ||
        !connection.sourceHandle
      ) {
        return;
      }
      if (isNoteNodeId(connection.target) || connection.target === WHEN_NODE_ID || connection.target === FIRST_STEP_NODE_ID) return;
      // "Then" on the When… card: the target becomes the first step.
      if (connection.source === WHEN_NODE_ID) {
        setFirstStep(connection.target);
        return;
      }
      const sourceNode = builderNodes.find(
        (n) => n.node_key === connection.source
      );
      if (!sourceNode) return;
      // Self-loops are a footgun (a button whose target is its own
      // node = infinite reprompt). Reject silently — the user can
      // still wire one via the per-node dropdown if they really want.
      if (connection.source === connection.target) return;
      // Only a step allowed before a private reply may lead into one (Instagram's one reply per comment).
      const target = builderNodes.find((n) => n.node_key === connection.target);
      if (target && !canRouteInto(sourceNode.node_type, target)) return;
      const patch = applyEdgeConnection(
        sourceNode,
        connection.sourceHandle,
        connection.target
      );
      if (patch) updateNodeConfig(connection.source, patch);
    },
    [locked, builderNodes, updateNodeConfig, setFirstStep]
  );

  // Keyboard delete (Backspace / Delete) + drag-to-trash. React-Flow
  // fires this with the set of deleted-node objects; we route each
  // through the editor context's removeNode (which now also unlinks
  // inbound references so no dangling arrows survive). Closing the
  // side panel on delete keeps the UI honest if the user deleted the
  // node currently being edited.
  const handleNodesDelete = useCallback(
    (deleted: RfNode<NodeData>[]) => {
      for (const n of deleted) {
        if (n.id === WHEN_NODE_ID) continue;
        if (isNoteNodeId(n.id)) {
          const id = n.id.slice('note:'.length);
          setState((s) => ({ ...s, canvas_notes: removeNote(readNotes(s.canvas_notes), id) }), { key: null });
          continue;
        }
        removeNode(n.id);
        if (selectedNodeKey === n.id) setSelectedNodeKey(null);
      }
    },
    [removeNode, selectedNodeKey, setState, setSelectedNodeKey]
  );

  // Edge delete: clear the source node's slot rather than removing
  // anything. Edges are derived from configs, so the only way to
  // "delete" one is to null out its underlying next_node_key.
  const clearSlot = useCallback(
    (source: string, sourceHandle: string) => {
      if (source === WHEN_NODE_ID) {
        setFirstStep(null);
        return;
      }
      const sourceNode = builderNodes.find((n) => n.node_key === source);
      if (!sourceNode) return;
      const patch = applyEdgeConnection(sourceNode, sourceHandle, '');
      if (patch) updateNodeConfig(source, patch);
    },
    [builderNodes, updateNodeConfig, setFirstStep]
  );

  const handleEdgesDelete = useCallback(
    (deleted: RfEdge[]) => {
      for (const e of deleted) {
        if (e.sourceHandle) clearSlot(e.source, e.sourceHandle);
      }
    },
    [clearSlot]
  );

  // Edge hover drives the × button. Clearing waits a beat so moving
  // the pointer from the edge onto the button doesn't hide it first.
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  // A click on a line keeps its + and × up (the edges are controlled, so React Flow's own selection doesn't stick).
  const [pickedEdgeId, setPickedEdgeId] = useState<string | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverEdge = useCallback((id: string | null) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    if (id) setHoveredEdgeId(id);
    else hoverTimer.current = setTimeout(() => setHoveredEdgeId(null), 150);
  }, []);
  useEffect(() => () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
  }, []);
  // A removed edge unmounts its × before onMouseLeave fires, so drop a
  // hover id whose edge is gone. Edge ids are deterministic; a stale id
  // would otherwise show the × on a later re-created edge unhovered.
  const [hoverEdgesSeen, setHoverEdgesSeen] = useState(rfEdges);
  if (hoverEdgesSeen !== rfEdges) {
    setHoverEdgesSeen(rfEdges);
    if (hoveredEdgeId && !rfEdges.some((e) => e.id === hoveredEdgeId)) setHoveredEdgeId(null);
    if (pickedEdgeId && !rfEdges.some((e) => e.id === pickedEdgeId)) setPickedEdgeId(null);
  }
  // Drop-to-create: a handle drag released on empty canvas opens a
  // step picker at the drop point. Picking creates the step there and
  // wires the dragged slot to it.
  const [dropPicker, setDropPicker] = useState<{
    x: number;
    y: number;
    flow: { x: number; y: number };
    source: string;
    handle: string;
    /** Set when the picker came from "+" on a line: the new step leads on to this step. */
    insertBefore?: string;
  } | null>(null);
  const insertOnEdge = useCallback((source: string, handle: string, target: string, clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (locked || !rect) return;
    setDropPicker({
      x: Math.max(8, Math.min(clientX - rect.left + 12, rect.width - PICKER_WIDTH - 8)),
      y: Math.max(8, Math.min(clientY - rect.top - 24, rect.height - PICKER_HEIGHT - 8)),
      flow: reactFlow.screenToFlowPosition({ x: clientX, y: clientY }),
      source,
      handle,
      insertBefore: target,
    });
  }, [locked, reactFlow]);
  const edgeActions = useMemo<EdgeActions>(
    () => ({ locked, hoveredId: hoveredEdgeId, pickedId: pickedEdgeId, hover: hoverEdge, clearSlot, insert: insertOnEdge }),
    [locked, hoveredEdgeId, pickedEdgeId, hoverEdge, clearSlot, insertOnEdge]
  );


  const handleConnectEnd = useCallback<OnConnectEnd>(
    (event, connection) => {
      if (locked || connection.isValid || connection.toNode) return;
      const { fromNode, fromHandle } = connection;
      if (!fromNode || fromHandle?.type !== 'source' || !fromHandle.id) return;
      const point = 'changedTouches' in event ? event.changedTouches[0] : event;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!point || !rect) return;
      // Released on a card body (away from its handle): link to that
      // card instead of offering a new step. event.target can be where
      // the drag started, so look the card up from the pointer.
      const card = document.elementFromPoint(point.clientX, point.clientY)?.closest('.react-flow__node');
      if (card) {
        const target = card.getAttribute('data-id');
        if (!target || target === WHEN_NODE_ID || isNoteNodeId(target)) return;
        const targetNode = builderNodes.find((n) => n.node_key === target);
        // Start nodes take no inbound edges; handleConnect drops self-loops.
        if (target && targetNode && targetNode.node_type !== 'start') {
          handleConnect({ source: fromNode.id, sourceHandle: fromHandle.id, target, targetHandle: null });
        }
        return;
      }
      // Keep the picker inside the canvas when the drop is near an edge.
      setDropPicker({
        x: Math.max(8, Math.min(point.clientX - rect.left, rect.width - PICKER_WIDTH - 8)),
        y: Math.max(8, Math.min(point.clientY - rect.top, rect.height - PICKER_HEIGHT - 8)),
        flow: reactFlow.screenToFlowPosition({ x: point.clientX, y: point.clientY }),
        source: fromNode.id,
        handle: fromHandle.id,
      });
    },
    [locked, reactFlow, builderNodes, handleConnect]
  );

  const openNextStep = useCallback<OpenNextStep>((source, handle, clientX, clientY) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (locked || !rect) return;
    const flow = reactFlow.screenToFlowPosition({ x: clientX, y: clientY });
    setDropPicker({
      x: Math.max(8, Math.min(clientX - rect.left + 12, rect.width - PICKER_WIDTH - 8)),
      y: Math.max(8, Math.min(clientY - rect.top - 24, rect.height - PICKER_HEIGHT - 8)),
      // The new step lands to the right of the output that was clicked.
      flow: { x: flow.x + 90, y: flow.y },
      source,
      handle,
    });
  }, [locked, reactFlow]);

  const handleDropPick = useCallback(
    (type: NodeType) => {
      if (!dropPicker) return;
      const sourceNode = builderNodes.find((n) => n.node_key === dropPicker.source);
      const key = addNode(type);
      // The target handle sits on the card's left edge, so placing the
      // card's top-left at the drop point lands the arrow there.
      updateNodePosition(key, dropPicker.flow.x, dropPicker.flow.y - 24);
      if (dropPicker.source === WHEN_NODE_ID) {
        setFirstStep(key);
      } else if (sourceNode) {
        const patch = applyEdgeConnection(sourceNode, dropPicker.handle, key);
        if (patch) updateNodeConfig(sourceNode.node_key, patch);
      }
      // Inserted on a line: a step with one "next" leads on to the old target (one with buttons is left for the author).
      if (dropPicker.insertBefore) {
        const onward = applyEdgeConnection({ node_key: key, node_type: type, config: {} } as BuilderNode, 'next', dropPicker.insertBefore);
        // The same rule as drawing a line by hand: only a step allowed before a private reply may lead into one.
        const target = builderNodes.find((n) => n.node_key === dropPicker.insertBefore);
        if (onward && target && canRouteInto(type, target)) updateNodeConfig(key, onward);
      }
      setDropPicker(null);
      selectNode(key);
    },
    [dropPicker, builderNodes, addNode, updateNodePosition, updateNodeConfig, selectNode, setFirstStep]
  );

  // ---- Stage 5 add-step menu, notes and tools ----
  const viewportCenter = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    // The middle of what is visible: left of the floating step panel when it is open.
    const width = panelShown && !phone ? Math.max(rect.width - PANEL_ROOM, rect.width / 2) : rect.width;
    return reactFlow.screenToFlowPosition({ x: rect.left + width / 2, y: rect.top + rect.height / 2 });
  }, [reactFlow, panelShown, phone]);
  const addStepAtCenter = useCallback((type: NodeType) => {
    // Beside the selected step when there is one, else the middle of the view; then down to the
    // first spot no card covers, so steps added in a row never stack on each other or the When card.
    const others = reactFlow.getNodes();
    const anchor = selectedNodeKey ? others.find((n) => n.id === selectedNodeKey) : undefined;
    const center = viewportCenter();
    let x = anchor ? anchor.position.x + (anchor.measured?.width ?? NODE_WIDTH) + 80 : center.x - NODE_WIDTH / 2;
    let y = anchor ? anchor.position.y : center.y - NODE_HEIGHT / 2;
    const covered = (px: number, py: number) => others.some((n) => {
      const w = n.measured?.width ?? NODE_WIDTH;
      const h = n.measured?.height ?? NODE_HEIGHT;
      return px < n.position.x + w + 24 && px + NODE_WIDTH + 24 > n.position.x && py < n.position.y + h + 24 && py + NODE_HEIGHT + 24 > n.position.y;
    });
    for (let i = 0; i < 40 && covered(x, y); i++) y += 48;
    if (covered(x, y)) { x += NODE_WIDTH + 80; y = anchor ? anchor.position.y : center.y - NODE_HEIGHT / 2; }
    const key = addNode(type);
    updateNodePosition(key, x, y);
    setAddMenuOpen(false);
    selectNode(key);
  }, [addNode, viewportCenter, updateNodePosition, selectNode, reactFlow, selectedNodeKey]);
  const addNoteAtCenter = useCallback(() => {
    const center = viewportCenter();
    setState((s) => ({ ...s, canvas_notes: addNote(readNotes(s.canvas_notes), center.x - 110, center.y - 40) }), { key: null });
    setAddMenuOpen(false);
  }, [viewportCenter, setState]);
  const arrange = useCallback(() => {
    const measured = new Map(reactFlow.getNodes().map(n => [n.id, n.measured]));
    const edges = deriveCanvasEdges(builderNodes);
    const laid = autoLayout(builderNodes.map(n => ({ id: n.node_key, ...canvasNodeDimensions(n, measured.get(n.node_key)) })), edges, { direction: 'LR', rankSep: 100, nodeSep: 70 });
    // Button 1's step on top, then button 2's: lines run straight instead of crossing.
    const positions = orderChildrenBySlot(laid, builderNodes, edges, 70, key => measured.get(key)?.height);
    // Arrange is an edit: one undo step puts every card back.
    updateNodePositions(Object.fromEntries(positions), { record: true });
    requestAnimationFrame(() => requestAnimationFrame(() => void reactFlow.fitView({ padding: fitPadding(0.2), duration: 300 })));
  }, [reactFlow, builderNodes, updateNodePositions, fitPadding]);
  const triggerBlockedReason = addTriggerBlocked === 'onlyInstagram' ? tm('onlyInstagram')
    : addTriggerBlocked ? tm(addTriggerBlocked === 'limitReached' ? 'limitReached' : 'notCombinable', { max: MAX_TRIGGERS }) : null;
  const pickTrigger = useCallback((type: FlowTriggerType) => {
    setState((s) => addExtraTrigger(s, type), { key: null });
    openTrigger(triggers.length);
  }, [setState, openTrigger, triggers.length]);

  // Escape closes the side panel (a field's own Escape, a menu or a dialog wins).
  useEffect(() => {
    if (!selectedNodeKey && selectedTrigger === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if ((event.target as Element | null)?.closest?.('[role="dialog"],[role="listbox"],[role="menu"]')) return;
      setSelectedNodeKey(null);
      setSelectedTrigger(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedNodeKey, selectedTrigger, setSelectedNodeKey]);

  // Wrapped mutators that target the currently-selected node — pass to
  // the form so each keystroke goes through the editor context (which
  // flips `dirty` and feeds the validator).
  const onSelectedUpdateConfig = useCallback(
    (patch: Record<string, unknown>) => {
      if (selectedNodeKey) updateNodeConfig(selectedNodeKey, patch);
    },
    [selectedNodeKey, updateNodeConfig]
  );

  // A card's trash button: the same removal as the Delete key.
  const deleteStep = useCallback((key: string) => {
    removeNode(key);
    if (selectedNodeKey === key) setSelectedNodeKey(null);
  }, [removeNode, selectedNodeKey, setSelectedNodeKey]);

  const handleDeleteSelected = useCallback(() => {
    if (!selectedNodeKey) return;
    removeNode(selectedNodeKey);
    setSelectedNodeKey(null);
  }, [selectedNodeKey, removeNode, setSelectedNodeKey]);

  // "Make first step" points the When… card at the step, as dragging its arrow does: with a folded
  // Start step it moves the Start step's next (the flow's entry stays the Start), so nothing is orphaned.
  const handleSetEntry = useCallback(() => {
    if (!selectedNodeKey) return;
    setFirstStep(selectedNodeKey);
  }, [selectedNodeKey, setFirstStep]);

  const panelOpen = !!selectedNode || selectedTrigger !== null;
  // A step opened near the right edge would sit under the floating panel: pan it into view.
  useEffect(() => {
    if (!selectedNodeKey) return;
    if (phone) return panAboveSheet(selectedNodeKey);
    // Two frames: a step that was just added is on the canvas (and measured) by then.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
      const node = reactFlow.getNode(selectedNodeKey);
      const rect = containerRef.current?.getBoundingClientRect();
      if (!node || !rect) return;
      // + 40: the output "+" stubs stand just right of the card.
      const right = reactFlow.flowToScreenPosition({ x: node.position.x + (node.measured?.width ?? NODE_WIDTH) + 40, y: node.position.y }).x;
      const limit = rect.right - PANEL_ROOM - 16;
      if (right <= limit) return;
      const view = reactFlow.getViewport();
      void reactFlow.setViewport({ ...view, x: view.x - (right - limit) }, { duration: 300 });
    }); });
    return () => cancelAnimationFrame(frame);
  }, [selectedNodeKey, reactFlow, phone, panAboveSheet]);
  // Phone: a bottom sheet (settings or the step menu) is up, so the tools under it are put away.
  const sheetOpen = phone && (panelOpen || !!dropPicker || addMenuOpen);
  // The side panel is open and takes room from the canvas's right side.
  const sidePanel = panelOpen && !phone;
  const tools = 'inline-flex size-9 items-center justify-center rounded-full text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50';
  const chip = 'inline-flex size-9 items-center justify-center rounded-full border border-border/70 bg-card/85 text-foreground shadow-sm backdrop-blur-md transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary';

  return (
    <PhoneCanvasContext.Provider value={phone}>
    <div className="flow-studio-workspace h-full min-h-0" data-phone-canvas={phone ? '' : undefined}>
      <div className="flex h-full min-h-0">
      <div data-support-area="automation.flow-builder.canvas" ref={containerRef} className="relative h-full min-w-0 flex-1 overflow-hidden" data-panel={panelOpen ? 'open' : 'closed'}>
      {/* The selected step's or trigger's editor: a sheet floating over the canvas's right side. */}
      {selectedNode ? (
        <NodeInspector
          node={selectedNode}
          issues={issues.filter((i) => i.node_key === selectedNode.node_key)}
          revealed={reveal?.target === 'node' && reveal.key === selectedNode.node_key}
          isEntry={selectedNode.node_key === firstStepId}
          allNodes={builderNodes}
          onClose={() => setSelectedNodeKey(null)}
          onUpdateConfig={onSelectedUpdateConfig}
          onDelete={locked ? undefined : handleDeleteSelected}
          onSetEntry={entryIsLocked ? undefined : handleSetEntry}
          readOnly={locked}
          sheet={phone}
          t={t}
        />
      ) : selectedTrigger !== null ? (
        // Keyed by trigger, so opening another trigger starts on its summary, not the last one's form.
        <TriggerInspector key={`${selectedTrigger}:${reveal?.target === 'trigger' ? reveal.seq : 0}`} index={selectedTrigger}
          revealed={reveal?.target === 'trigger'} issues={issues.filter((i) => i.scope === 'trigger' && !shownInPlace(i))} onClose={() => setSelectedTrigger(null)} onRemove={removeTriggerAt}
          triggerTypes={triggerTypes} readOnly={locked} sheet={phone} />
      ) : null}
        {/* With nothing selected, the automation's summary floats over the canvas as a card the size of its content. */}
        {!panelOpen && summaryOpen && (
          <FlowSummaryPanel onCollapse={() => setSummaryOpen(false)} steps={builderNodes.length} triggers={triggers.length} />
        )}
        <NextStepContext.Provider value={locked ? null : openNextStep}>
        <DeleteStepContext.Provider value={locked ? null : deleteStep}>
        <EdgeActionsContext.Provider value={edgeActions}>
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          fitView
          fitViewOptions={{ padding: fitPadding(0.25), maxZoom: 1, minZoom: 0.6, nodes: openOn }}
          proOptions={{ hideAttribution: true }}
          onNodesChange={handleNodesChange}
          onNodeDragStop={handleNodeDragStop}
          onNodeClick={(event, node) => { setPickedEdgeId(null); handleNodeClick(event, node); }}
          onEdgeClick={(_event, edge) => setPickedEdgeId(edge.id)}
          // A click on empty canvas closes the side panel and lets go of a picked line.
          onPaneClick={() => { setSelectedNodeKey(null); setSelectedTrigger(null); setPickedEdgeId(null); }}
          onConnect={handleConnect}
          onConnectEnd={handleConnectEnd}
          onNodesDelete={handleNodesDelete}
          onEdgesDelete={handleEdgesDelete}
          onEdgeMouseEnter={(_event, edge) => hoverEdge(edge.id)}
          onEdgeMouseLeave={() => hoverEdge(null)}
          // Default is "Backspace" only — accept both so Mac users
          // hitting Delete (Fn+Backspace) get the same behavior.
          // Locked: nothing is deletable, draggable or connectable.
          deleteKeyCode={locked ? null : ['Backspace', 'Delete']}
          nodesDraggable={!locked && !touchDrag}
          nodesConnectable={!locked}
          edgesFocusable={!locked}
          elementsSelectable={!locked}
          // Lower default min/max zoom than the lib's defaults; the
          // tiles already truncate their summary at a reasonable
          // size, so we don't need to zoom past 1.5x.
          minZoom={0.2}
          maxZoom={1.5}
          // A click on an output opens the next-step menu instead of a click-to-connect mode.
          connectOnClick={false}
        >
          {/* A soft surface with a faint dot grid (studio.css tokens, light and dark). */}
          <Background
            variant={BackgroundVariant.Dots}
            gap={24}
            size={1.5}
            color="var(--flow-dot)"
            bgColor="var(--flow-surface)"
          />
          {mapOpen && <MiniMap
            style={{ width: 180, height: 110 }}
            pannable
            zoomable
            nodeColor={(n) => {
              const data = n.data as Partial<NodeData>;
              return data.node ? nodeColors(data.node.node_type).solid : n.type === 'note' ? groupColors('extras').solid : groupColors('start').solid;
            }}
            nodeStrokeWidth={0}
            nodeBorderRadius={3}
            maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
            maskStrokeColor="var(--primary)"
            maskStrokeWidth={1.5}
            className={cn('!border-border !bg-card !overflow-hidden !rounded-xl !border !shadow-sm !bottom-16 transition-[margin]', sidePanel && '!mr-[392px]')}
          />}
          {/* Top right: "+ Add step" as an outline button (Set live is the one filled button), left of the step panel when it is open. */}
          <Panel position="top-right" className={cn('!top-4 transition-[right] duration-200', sidePanel ? '!right-[404px]' : '!right-4')}>
            <div className="flex flex-col items-center gap-2">
              {phone ? (
                // The same menu, as a bottom sheet (PhoneStepSheet below).
                <button type="button" aria-label={tc('addStep')} title={tc('addStep')} aria-haspopup="dialog" disabled={locked} data-testid="add-step-button" onClick={() => setAddMenuOpen(true)}
                  className={ADD_STEP_BUTTON}>
                  <Plus className="size-5" />
                </button>
              ) : <Popover open={addMenuOpen && !locked} onOpenChange={setAddMenuOpen}>
                <PopoverTrigger aria-label={tc('addStep')} title={tc('addStep')} disabled={locked} data-testid="add-step-button"
                  className={ADD_STEP_BUTTON}>
                  <Plus className="size-5" />
                </PopoverTrigger>
                <PopoverContent side="left" align="start" className="flex max-h-[75vh] w-[420px] max-w-[calc(100vw-5rem)] flex-col overflow-hidden p-0">
                  <AddStepList variant="tiles" nodeTypes={nodeTypes} caps={caps} channel={channelScope} onPick={addStepAtCenter}
                    onTrigger={addTriggerBlocked ? undefined : () => { setAddMenuOpen(false); setPickingTrigger(true); }}
                    triggerBlockedReason={triggerBlockedReason}
                    onNote={notes.length < CANVAS_NOTE_LIMITS.notes ? addNoteAtCenter : undefined} />
                </PopoverContent>
              </Popover>}
            </div>
          </Panel>
          <Panel position="bottom-right" className={cn('!bottom-4 transition-[right] duration-200', sidePanel ? '!right-[404px]' : '!right-4')}>
            <button type="button" className={cn(chip, sheetOpen && 'hidden')} onClick={() => setHelpOpen(true)} aria-label={tc('help')} title={tc('help')} data-testid="canvas-help">
              <CircleHelp className="size-4" />
            </button>
          </Panel>
        </ReactFlow>
        {/* One glass toolbar at the bottom centre (Figma, Miro): zoom | fit, tidy up, map, lock. */}
        <div data-support-area="automation.flow-builder.canvas.tools" role="toolbar" aria-label={tc('tools')} data-canvas-toolbar
          style={{ left: sidePanel ? `calc(50% - ${PANEL_ROOM / 2}px)` : '50%' }}
          className={cn('absolute bottom-4 z-10 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-border/70 bg-card/85 p-1 shadow-[0_10px_30px_-12px_rgb(15_23_42/0.35)] backdrop-blur-md transition-[left] duration-200', sheetOpen && 'hidden')}>
          {/* Fingers pinch instead. */}
          {!phone && <>
          <button type="button" className={tools} onClick={() => void reactFlow.zoomOut({ duration: 200 })} aria-label={tc('zoomOut')} title={tc('zoomOut')}>
            <ZoomOut className="size-4" />
          </button>
          <ZoomReadout onReset={() => void reactFlow.zoomTo(1, { duration: 200 })} label={tc('resetZoom')} />
          <button type="button" className={tools} onClick={() => void reactFlow.zoomIn({ duration: 200 })} aria-label={tc('zoomIn')} title={tc('zoomIn')}>
            <ZoomIn className="size-4" />
          </button>
          <span aria-hidden className="mx-1 h-5 w-px bg-border" />
          </>}
          <button type="button" className={tools} onClick={() => void reactFlow.fitView({ padding: fitPadding(0.2), duration: 300 })} aria-label={tc('fit')} title={tc('fit')}>
            <Maximize className="size-4" />
          </button>
          <button type="button" className={tools} disabled={locked} onClick={arrange} aria-label={tc('arrange')} title={tc('arrange')}>
            <LayoutGrid className="size-4" />
          </button>
          <button type="button" className={cn(tools, mapOpen && 'bg-primary-soft text-primary')} onClick={() => setMapOpen((v) => !v)}
            aria-pressed={mapOpen} aria-label={mapOpen ? tc('hideMap') : tc('showMap')} title={mapOpen ? tc('hideMap') : tc('showMap')}>
            <MapIcon className="size-4" />
          </button>
          <button type="button" className={cn(tools, locked && 'bg-primary-soft text-primary')} onClick={() => setLocked(value => !value)}
            aria-pressed={locked} aria-label={locked ? t('unlockCanvas') : t('lockCanvas')} title={locked ? t('unlockCanvas') : t('lockCanvas')}>
            {locked ? <Lock className="size-4" /> : <LockOpen className="size-4" />}
          </button>
        </div>
        </EdgeActionsContext.Provider>
        </DeleteStepContext.Provider>
        </NextStepContext.Provider>
        {!panelOpen && !summaryOpen && (
          <button type="button" onClick={() => setSummaryOpen(true)} aria-label={tc('showDetails')} title={tc('showDetails')}
            data-testid="show-flow-summary"
            // On a phone it stands in the corner: halfway down it would cover a step.
            className={cn('border-border bg-card text-muted-foreground hover:text-foreground absolute left-3 z-10 inline-flex h-9 items-center gap-1 rounded-full border pr-2 pl-3 text-xs font-medium shadow-sm transition-colors', phone ? 'top-4' : 'top-1/2 -translate-y-1/2')}>
            {/* A labelled pill, so its purpose reads without hovering. */}
            {tc('showDetailsShort')}
            <ChevronRight className="size-4" />
          </button>
        )}
        {phone && dropPicker && !locked && (
          <PhoneStepSheet
            title={t('addStepHere')}
            onClose={() => setDropPicker(null)}
            onPickType={handleDropPick}
            // A step put into a line is a new one; an exit may also lead to a step that is there already.
            targets={dropPicker.insertBefore ? [] : connectTargets(builderNodes, dropPicker.source, dropPicker.handle, { whenAllowed: !entryIsLocked || !!foldedStart })}
            onPickTarget={(target) => {
              handleConnect({ source: dropPicker.source, sourceHandle: dropPicker.handle, target, targetHandle: null });
              setDropPicker(null);
            }}
          />
        )}
        {phone && addMenuOpen && !dropPicker && !locked && (
          <PhoneStepSheet title={tc('addStep')} onClose={() => setAddMenuOpen(false)} onPickType={addStepAtCenter} targets={[]} />
        )}
        {!phone && dropPicker && !locked && (
          <DropStepPicker
            x={dropPicker.x}
            y={dropPicker.y}
            onPick={handleDropPick}
            onClose={() => setDropPicker(null)}
            t={t}
          />
        )}
        {/* Empty flow: the "Choose first step" card says it; no second hint at the bottom. */}
      </div>
      </div>
      <TriggerPickerDialog open={pickingTrigger} onOpenChange={setPickingTrigger} offered={triggerTypes} scope={channelScope} onPick={pickTrigger} />
      <CanvasHelpDialog open={helpOpen} onOpenChange={setHelpOpen} phone={phone} />
    </div>
    </PhoneCanvasContext.Provider>
  );
}

// ============================================================
// Side panel — opens when a canvas node is clicked. Mounts the
// shared NodeConfigForm dispatcher so edits made here behave
// identically to the list view's per-card editor. Stage 5: it sits
// on the LEFT, with a header in the step group's colour.
// ============================================================

/** Room the floating step panel takes from the canvas's right side (its 380px width + 12px inset + a gap). */
const PANEL_ROOM = 404;
const SIDE_PANEL = 'soft-fields absolute top-3 right-3 bottom-3 z-20 flex w-[380px] max-w-[calc(100%-1.5rem)] min-h-0 flex-col overflow-hidden rounded-[20px] border border-border/80 bg-card shadow-[0_24px_60px_-20px_rgb(15_23_42/0.35)]';
/** The same editors on a phone: a sheet from the bottom, at most SHEET_FRACTION of the canvas. */
const PHONE_SHEET = 'soft-fields absolute inset-x-0 bottom-0 z-20 flex max-h-[70%] min-h-0 flex-col overflow-hidden rounded-t-[20px] border-t border-border/80 bg-card pb-[env(safe-area-inset-bottom)] shadow-[0_-16px_40px_-20px_rgb(15_23_42/0.35)]';
const ADD_STEP_BUTTON = 'inline-flex size-11 items-center justify-center rounded-full border border-primary/40 bg-card text-primary shadow-md transition-[transform,background-color] hover:scale-105 hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50 dark:bg-card';

/** The zoom level as a percentage; a click goes back to 100%. Its own component, so panning re-renders only it. */
function ZoomReadout({ onReset, label }: { onReset: () => void; label: string }) {
  const { zoom } = useViewport();
  return (
    <button type="button" onClick={onReset} aria-label={label} title={label}
      className="h-9 min-w-[3.25rem] rounded-full px-2 text-[12px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
      {Math.round(zoom * 100)}%
    </button>
  );
}

/** With nothing selected: the automation's name, channel, status, counts and description. */
function FlowSummaryPanel({ onCollapse, steps, triggers }: { onCollapse: () => void; steps: number; triggers: number }) {
  const tc = useTranslations('Flows.canvas');
  const th = useTranslations('Flows.header');
  const { flow, state, setState, channelScope } = useFlowEditor();
  const status = ({ draft: 'draft', active: 'live', paused: 'stopped', archived: 'archived' } as const)[state.status];
  const statusTone = { live: 'text-emerald-700 dark:text-emerald-400', stopped: 'text-amber-700 dark:text-amber-300', draft: 'text-muted-foreground', archived: 'text-muted-foreground' }[status];
  const statusDot = { live: 'bg-emerald-500', stopped: 'bg-amber-500', draft: 'bg-muted-foreground/60', archived: 'bg-muted-foreground/60' }[status];
  // Three facts as small tiles: the number large, what it counts under it.
  const stat = (Icon: typeof Zap, tone: string, label: string, value: number) => (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl bg-muted/70 px-2.5 py-2">
      <dt className="flex min-w-0 items-center gap-1 text-[11px] font-medium text-muted-foreground">
        <Icon aria-hidden className={cn('size-3 shrink-0', tone)} /><span className="truncate">{label}</span>
      </dt>
      <dd className="text-lg leading-none font-semibold tabular-nums text-foreground">{value.toLocaleString()}</dd>
    </div>
  );
  return (
    <aside data-support-area="automation.flow-builder.summary-panel" className="soft-fields absolute top-14 left-3 z-10 flex max-h-[calc(100%-4.5rem)] w-[300px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-border/70 bg-card shadow-lg" aria-label={tc('summaryTitle')} data-testid="flow-summary-panel">
      {/* The flow: its channel's mark, its name, and Live / Draft · channel under it. */}
      <div className="flex items-center gap-3 px-4 pt-3.5 pb-3">
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted [&_[data-channel-glyph]]:size-6">
          {channelScope !== 'any' ? <ChannelGlyph channel={channelScope} /> : <Zap className="size-5 text-amber-600 dark:text-amber-400" />}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15px] font-semibold leading-tight text-foreground" title={state.name || undefined}>{state.name || th('namePlaceholder')}</h3>
          <dl className="mt-1 flex min-w-0 items-center gap-1.5 text-xs font-medium">
            <dt className="sr-only">{tc('summaryStatus')}</dt>
            <dd className={cn('inline-flex shrink-0 items-center gap-1', statusTone)}>
              <span aria-hidden className={cn('size-1.5 rounded-full', statusDot)} />{th(`status.${status}`)}
            </dd>
            <dt className="sr-only">{tc('summaryChannel')}</dt>
            <dd className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <span aria-hidden className="text-muted-foreground/50">·</span><span className="truncate">{tc(`summaryChannels.${channelScope}`)}</span>
            </dd>
          </dl>
        </div>
        <Button variant="ghost" size="icon-sm" className="shrink-0 self-start" onClick={onCollapse} aria-label={tc('collapsePanel')} title={tc('collapsePanel')}>
          <ChevronLeft className="h-4 w-4" />
        </Button>
      </div>
      <div className="slim-scroll flex min-h-0 flex-col gap-3.5 overflow-y-auto px-4 pb-4">
        <dl className="grid grid-cols-3 gap-2">
          {stat(Zap, 'text-amber-600 dark:text-amber-400', tc('summaryTriggers'), triggers)}
          {stat(ListOrdered, 'text-violet-600 dark:text-violet-400', tc('summarySteps'), steps)}
          {stat(Activity, 'text-sky-600 dark:text-sky-400', th('runs'), flow.execution_count ?? 0)}
        </dl>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          {th('descriptionLabel')}
          <Textarea value={state.description} rows={3} placeholder={th('descriptionPlaceholder')}
            onChange={(e) => setState((s) => ({ ...s, description: e.target.value }))} className="min-h-0 resize-none rounded-xl border-transparent bg-muted! text-[13px] leading-relaxed shadow-none" />
        </label>
        {/* How to work the canvas, quietly at the foot. */}
        <p className="flex items-start gap-2 rounded-xl border border-dashed border-border px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <MousePointerClick aria-hidden className="mt-px size-3.5 shrink-0" />{tc('summaryHint')}
        </p>
      </div>
    </aside>
  );
}

/** "?" on the canvas: how to move around, by mouse or trackpad, or by touch on a phone. */
function CanvasHelpDialog({ open, onOpenChange, phone }: { open: boolean; onOpenChange: (open: boolean) => void; phone: boolean }) {
  const tc = useTranslations('Flows.canvas');
  const row = (Icon: typeof Hand, title: string, how: string) => (
    <li className="flex items-center gap-4 border-b border-border py-3 last:border-0">
      <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><Icon className="size-5" /></span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-foreground">{title}</span>
        <span className="block text-sm text-muted-foreground">{how}</span>
      </span>
    </li>
  );
  const shared = (
    <>
      {row(MousePointerClick, tc('helpSelect'), tc('helpSelectHow'))}
      {row(Undo2, tc('helpUndo'), tc('helpUndoHow'))}
    </>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="automation.flow-builder.canvas-help" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{tc('helpTitle')}</DialogTitle>
          <DialogDescription>{tc('helpIntro')}</DialogDescription>
        </DialogHeader>
        {phone ? (
          <ul>
            {row(Hand, tc('helpPan'), tc('helpPanTouch'))}
            {row(ZoomIn, tc('helpZoom'), tc('helpZoomTouch'))}
            {row(Move, tc('helpMove'), tc('helpMoveTouch'))}
            {row(Plus, tc('helpConnect'), tc('helpConnectTouch'))}
            {row(MousePointerClick, tc('helpSelect'), tc('helpSelectTouch'))}
            {row(Undo2, tc('helpUndo'), tc('helpUndoHow'))}
          </ul>
        ) : <Tabs defaultValue="mouse">
          <TabsList>
            <TabsTrigger value="mouse">{tc('helpMouse')}</TabsTrigger>
            <TabsTrigger value="trackpad">{tc('helpTrackpad')}</TabsTrigger>
          </TabsList>
          <TabsContent value="mouse">
            <ul>{row(Hand, tc('helpPan'), tc('helpPanMouse'))}{row(ZoomIn, tc('helpZoom'), tc('helpZoomMouse'))}{shared}</ul>
          </TabsContent>
          <TabsContent value="trackpad">
            <ul>{row(Hand, tc('helpPan'), tc('helpPanTrackpad'))}{row(ZoomIn, tc('helpZoom'), tc('helpZoomTrackpad'))}{shared}</ul>
          </TabsContent>
        </Tabs>}
      </DialogContent>
    </Dialog>
  );
}

function NodeInspector({
  node,
  issues,
  revealed,
  isEntry,
  allNodes,
  onClose,
  onUpdateConfig,
  onDelete,
  onSetEntry,
  readOnly,
  sheet,
  t,
}: {
  node: BuilderNode | null;
  /** The validator's issues for this step (shown above its settings). */
  issues: ValidationIssue[];
  /** Set live sent the author here: its settings are outlined until the errors are fixed. */
  revealed: boolean;
  isEntry: boolean;
  allNodes: BuilderNode[];
  onClose: () => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  /** Omitted while the canvas is locked. */
  onDelete?: () => void;
  /** Absent while the entry is locked (a comment flow starts with its private reply). */
  onSetEntry?: () => void;
  /** Canvas locked: show the settings but block every edit. */
  readOnly: boolean;
  /** Phone: a sheet from the bottom instead of the side panel. */
  sheet: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const { channelScope } = useFlowEditor();
  if (!node) return null;
  const label = t(`nodes.${node.node_type}.label`);
  const hasError = issues.some((i) => i.severity === 'error');
  const outlined = revealed && hasError;
  return (
    <aside data-support-area="automation.flow-builder.step-panel" className={cn('flow-studio-inspector', sheet ? PHONE_SHEET : SIDE_PANEL)} aria-label={t('studioInspector')} data-testid="step-panel" data-sheet={sheet ? 'bottom' : 'side'}>
        {sheet && <SheetGrabBar />}
        <div className="border-border flex items-center gap-3 border-b px-4 py-4">
          <NodeIconChip type={node.node_type} size={36} iconSize={18} />
          <div className="min-w-0 flex-1">
            <h3 className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-base font-semibold text-foreground">
              <span>{label}</span>
              {isEntry && (
                <span className="whitespace-nowrap rounded-full bg-primary-soft px-2 py-0.5 text-[10px] font-semibold text-primary">
                  {t('badgeEntry')}
                </span>
              )}
            </h3>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              {t(blurbKey(node.node_type, channelScope))}
            </p>
          </div>
          {/* One menu for the step's tools, as in the Simple builder. */}
          {((!isEntry && onSetEntry && !readOnly) || onDelete) && (
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={t('basic.stepTools', { step: label })} title={t('basic.stepTools', { step: label })}
                className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
                <Ellipsis className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {!isEntry && onSetEntry && !readOnly && <DropdownMenuItem onClick={onSetEntry}><Flag className="h-3.5 w-3.5" />{t('setAsEntry')}</DropdownMenuItem>}
                {!isEntry && onSetEntry && !readOnly && onDelete && <DropdownMenuSeparator />}
                {onDelete && <DropdownMenuItem variant="destructive" onClick={onDelete}><Trash2 className="h-3.5 w-3.5" />{t('deleteNode')}</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button variant="ghost" size="icon-sm" className="rounded-full" onClick={onClose} aria-label={t('studioClose')}><X className="h-4 w-4" /></Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
          {readOnly && <p className="text-muted-foreground flex items-center gap-1.5 text-xs"><Lock className="h-3.5 w-3.5" />{t('studioLockedHint')}</p>}
          {/* disabled stops native controls; inert also stops custom
              clickable rows, so a locked canvas can't be rewired here. */}
          {issues.some((i) => !shownInPlace(i, node.node_type)) && (
            <div data-support-area="automation.flow-builder.validation" data-testid="step-issues" className={cn('flex flex-col gap-0.5 rounded-xl p-1.5',
              hasError ? 'bg-red-500/[0.07]' : 'bg-amber-500/[0.09]')}>
              {issues.filter((i) => !shownInPlace(i, node.node_type)).map((issue, ix) => <IssueLine key={ix} issue={issue} />)}
            </div>
          )}
          <ToFillNote place={{ step: node.node_key }} disabled={readOnly} />
          <fieldset disabled={readOnly} inert={readOnly} data-invalid={outlined || undefined}
            className={cn('m-0 flex min-w-0 flex-col gap-3 border-0 p-0', outlined && 'rounded-xl outline-2 outline-offset-4 outline-red-500/60 outline-dashed')}>
            <NodeConfigForm
              // Remount per node so per-form state (the delay unit) never carries across nodes.
              key={node.node_key}
              node={node}
              allNodes={allNodes}
              showAdvanced={false}
              onUpdateConfig={onUpdateConfig}
            />
          </fieldset>
        </div>

    </aside>
  );
}

/**
 * The trigger editor in the left side panel: a summary of what starts the
 * flow with an Edit button that opens the trigger's settings (the existing
 * trigger forms). The first trigger may change type while it is the only
 * one; a further trigger (Instagram, combinable types only) can be removed.
 */
function TriggerInspector({ index, onClose, onRemove, triggerTypes, readOnly, sheet, revealed = false, issues = [] }: {
  index: number;
  /** Set live sent the author here: open the settings straight away. */
  revealed?: boolean;
  /** The trigger's validator issues, listed under its settings. */
  issues?: ValidationIssue[];
  onClose: () => void;
  onRemove: (index: number) => void;
  triggerTypes: FlowTriggerType[];
  readOnly: boolean;
  /** Phone: a sheet from the bottom instead of the side panel. */
  sheet: boolean;
}) {
  const t = useTranslations('Flows.builder');
  const tm = useTranslations('Flows.multiTrigger');
  const { state, setState, channelScope } = useFlowEditor();
  const shareToStoryOn = useShareToStoryEnabled();
  const [editing, setEditing] = useState(revealed);
  const triggers = stackTriggers(state);
  const trigger = triggers[index];
  if (!trigger) return null;
  const g = groupColors('start');
  const detail = triggerDetail(trigger);
  const canChangeType = index === 0 && triggers.length === 1 && !readOnly;
  return (
    <aside data-support-area="automation.flow-builder.trigger-panel" className={sheet ? PHONE_SHEET : SIDE_PANEL} aria-label={t(triggerTitleKey(trigger.trigger_type, channelScope))} data-testid="trigger-panel" data-sheet={sheet ? 'bottom' : 'side'}>
      {sheet && <SheetGrabBar />}
      <div className="border-border flex items-center gap-3 border-b px-4 py-4">
        <span className="flex size-9 items-center justify-center rounded-lg" style={{ background: g.soft, color: g.solid }}><Zap className="size-[18px]" /></span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[11px] font-semibold text-muted-foreground">{index === 0 ? tm('primary') : tm('when')}</h3>
          <p className="mt-0.5 text-sm font-medium break-words text-foreground">{t(triggerTitleKey(trigger.trigger_type, channelScope))}</p>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('studioClose')}><X className="h-4 w-4" /></Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        {canChangeType && (
          <div>
            <label htmlFor="canvas-trigger-type" className="mb-1 block text-xs text-muted-foreground">{tm('triggerType')}</label>
            <Select value={trigger.trigger_type} onValueChange={(type) => setState((s) => applyTriggerType(s, type as FlowTriggerType), { key: null })}>
              <SelectTrigger id="canvas-trigger-type" className="max-w-full bg-muted"><SelectValue>{t(triggerTitleKey(trigger.trigger_type, channelScope))}</SelectValue></SelectTrigger>
              <SelectContent className="w-auto min-w-(--anchor-width) max-w-[min(24rem,var(--available-width))]">
                <TriggerTypeOptions offered={triggerTypes} scope={channelScope} value={trigger.trigger_type} />
              </SelectContent>
            </Select>
          </div>
        )}
        <ToFillNote place={{ trigger: index }} disabled={readOnly} />
        {index === 0 && issues.length > 0 && (
          <div data-testid="trigger-issues" className={cn('flex flex-col gap-0.5 rounded-xl p-1.5',
            issues.some((i) => i.severity === 'error') ? 'bg-red-500/[0.07]' : 'bg-amber-500/[0.09]')}>
            {issues.map((issue, ix) => <IssueLine key={ix} issue={issue} />)}
          </div>
        )}
        {editing ? (
          <fieldset disabled={readOnly} inert={readOnly} data-invalid={(revealed && issues.some((i) => i.severity === 'error')) || undefined}
            className={cn('m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0', revealed && issues.some((i) => i.severity === 'error') && 'rounded-xl outline-2 outline-offset-4 outline-red-500/60 outline-dashed')}>
            <TriggerForm type={trigger.trigger_type} config={trigger.config} instagramOnly={channelScope === 'instagram'} webchat={channelScope === 'webchat'} messenger={channelScope === 'messenger'} shareToStoryOn={shareToStoryOn}
              onChange={(config) => setState((s) => setTriggerConfig(s, index, config))} />
          </fieldset>
        ) : (
          <div className="rounded-lg border border-border bg-background p-3">
            {detail && <p className="mb-3 break-words text-xs text-foreground">{detail}</p>}
            <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)} disabled={readOnly}>
              {tm('edit')}
            </Button>
          </div>
        )}
      </div>
      {triggers.length > 1 && !readOnly && (
        <div className="border-border flex justify-end border-t px-3 py-3">
          <Button variant="ghost" size="sm" onClick={() => onRemove(index)} className="text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300">
            <Trash2 className="h-3.5 w-3.5" />{tm('removeTrigger')}
          </Button>
        </div>
      )}
    </aside>
  );
}

// ============================================================
// Drop-to-create picker — opens where a handle drag was released on
// empty canvas. Same search + categories as the block library.
// Escape or a click outside closes it.
// ============================================================

const PICKER_WIDTH = 260;
const PICKER_HEIGHT = 340;

function DropStepPicker({ x, y, onPick, onClose, t }: {
  x: number;
  y: number;
  onPick: (type: NodeType) => void;
  onClose: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { nodeTypes, channelScope } = useFlowEditor();
  const caps = useWorkspaceCapabilities();
  // Same grouped list as the "+" button. A step dropped here follows
  // another one, so the first-only private reply is never offered.
  return (
    <>
      <div className="absolute inset-0 z-10" onMouseDown={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-label={t('addStepHere')}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
        style={{ left: x, top: y, width: PICKER_WIDTH, maxHeight: PICKER_HEIGHT }}
        className="border-border bg-card absolute z-20 flex flex-col overflow-hidden rounded-xl border shadow-[0_14px_36px_-12px_rgba(0,0,0,0.45)]"
      >
        <p className="text-muted-foreground px-3 pt-2 text-[11px] font-semibold">{t('addStepHere')}</p>
        <AddStepList nodeTypes={nodeTypes} caps={caps} channel={channelScope} onPick={onPick} />
      </div>
    </>
  );
}

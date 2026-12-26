'use client';

/**
 * The flow canvas on a phone (v2.2-c, FLOW_PHONE_CANVAS_ENABLED): the bottom sheet that adds or links a
 * step, and the long press that moves one. flow-canvas.tsx mounts both; the rules are in phone-canvas.ts.
 */

import { createContext, useContext, useEffect, useRef, type RefObject } from 'react';
import { useTranslations } from 'next-intl';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AddStepList, FIRST_STEP_NODE_ID, WHEN_NODE_ID } from './canvas-extras';
import { useFlowEditor } from './flow-editor-state';
import { useTagNames } from './forms/use-pickers';
import { useWorkspaceCapabilities } from './palette';
import { LONG_PRESS_MS, movedBeyond, PRESS_SLOP_PX } from './phone-canvas';
import { NodeIconChip, summarizeNode, type BuilderNode, type NodeType } from './shared';

/** True while the canvas is laid out for a phone. */
export const PhoneCanvasContext = createContext(false);
export const usePhoneCanvas = () => useContext(PhoneCanvasContext);

/** The short bar at the top of a bottom sheet. Decoration only: the sheet closes by its button, Escape or a tap outside. */
export function SheetGrabBar() {
  return <span aria-hidden className="mx-auto mt-2 block h-1 w-9 shrink-0 rounded-full bg-border" />;
}

/**
 * The add-step sheet: new steps, and (from an exit) the steps already on the canvas it may lead to.
 * It sits inside the canvas, not in a portal, so Escape and a tap outside work as for the desktop picker.
 */
export function PhoneStepSheet({ title, onClose, onPickType, targets, onPickTarget }: {
  title: string;
  onClose: () => void;
  onPickType: (type: NodeType) => void;
  /** Steps the exit may be linked to; none leaves out the "Existing step" tab. */
  targets: BuilderNode[];
  onPickTarget?: (key: string) => void;
}) {
  const t = useTranslations('Flows.builder');
  const tc = useTranslations('Flows.canvas');
  const tSummary = useTranslations('Flows.summary');
  const { nodeTypes, channelScope } = useFlowEditor();
  const caps = useWorkspaceCapabilities();
  const tagNames = useTagNames();
  // The sheet itself takes the focus (so Escape works), not its search field: that would raise the keyboard.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  const newStep = <AddStepList nodeTypes={nodeTypes} caps={caps} channel={channelScope} onPick={onPickType} autoFocus={false} />;
  return (
    <>
      <div className="absolute inset-0 z-20 bg-background/40" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-label={title}
        data-testid="phone-step-sheet"
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
        className="absolute inset-x-0 bottom-0 z-30 flex max-h-[75%] min-h-0 flex-col overflow-hidden rounded-t-[20px] border-t border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-[0_-16px_40px_-20px_rgb(15_23_42/0.35)] outline-none"
      >
        <SheetGrabBar />
        <p className="px-4 pt-2 pb-1 text-sm font-semibold text-foreground">{title}</p>
        {targets.length > 0 ? (
          <Tabs defaultValue="new" className="min-h-0 flex-1">
            <TabsList className="mx-4 shrink-0">
              <TabsTrigger value="new">{tc('phoneNewStep')}</TabsTrigger>
              <TabsTrigger value="existing">{tc('phoneExistingStep')}</TabsTrigger>
            </TabsList>
            <TabsContent value="new" className="flex min-h-0 flex-col">{newStep}</TabsContent>
            <TabsContent value="existing" className="flex min-h-0 flex-col">
              <p className="px-4 pb-2 text-xs text-muted-foreground">{tc('phoneConnectHint')}</p>
              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {targets.map((node) => (
                  <button key={node.node_key} type="button" data-testid="connect-target" onClick={() => onPickTarget?.(node.node_key)}
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary">
                    <NodeIconChip type={node.node_type} size={28} iconSize={15} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground">{t(`nodes.${node.node_type}.label`)}</span>
                      <span className="block truncate text-xs text-muted-foreground">{summarizeNode(node, tSummary, tagNames)}</span>
                    </span>
                  </button>
                ))}
              </div>
            </TabsContent>
          </Tabs>
        ) : newStep}
      </div>
    </>
  );
}

interface LongPressDrag {
  enabled: boolean;
  getNodePosition: (id: string) => { x: number; y: number } | undefined;
  getZoom: () => number;
  onMove: (id: string, x: number, y: number) => void;
  /** The step that is lifted now; null once the finger is up. */
  onLift: (id: string | null) => void;
  onDrop: (id: string, x: number, y: number) => void;
}

/**
 * Press and hold a step, then drag it. A finger that moves sooner pans the canvas (React Flow's own
 * gesture), and a tap opens the step. The listeners sit on the canvas's container in the capture phase:
 * d3-zoom, below it, stops every touch event it handles.
 */
export function useLongPressDrag(containerRef: RefObject<HTMLElement | null>, drag: LongPressDrag) {
  const latest = useRef(drag);
  useEffect(() => { latest.current = drag; });
  const { enabled } = drag;
  useEffect(() => {
    const el = containerRef.current;
    if (!enabled || !el) return;
    let press: { id: string; touch: number; startX: number; startY: number; origin: { x: number; y: number }; active: boolean; at: { x: number; y: number } | null } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Forgets the press; a step that was lifted is put down where it is. */
    const end = () => {
      clearTimeout(timer);
      const done = press;
      press = null;
      if (!done?.active) return;
      if (done.at) latest.current.onDrop(done.id, done.at.x, done.at.y);
      latest.current.onLift(null);
    };
    const onStart = (event: TouchEvent) => {
      // A second finger: a pinch, not a press.
      if (event.touches.length !== 1) { end(); return; }
      const target = event.target as Element;
      const id = target.closest('.react-flow__node')?.getAttribute('data-id');
      if (!id || id === WHEN_NODE_ID || id === FIRST_STEP_NODE_ID) return;
      if (target.closest('.nodrag, .react-flow__handle, button, input, textarea, select, [contenteditable="true"]')) return;
      const origin = latest.current.getNodePosition(id);
      if (!origin) return;
      const touch = event.touches[0];
      press = { id, touch: touch.identifier, startX: touch.clientX, startY: touch.clientY, origin: { ...origin }, active: false, at: null };
      timer = setTimeout(() => {
        if (!press) return;
        press.active = true;
        latest.current.onLift(press.id);
        navigator.vibrate?.(10);
      }, LONG_PRESS_MS);
    };
    const onMove = (event: TouchEvent) => {
      if (!press) return;
      const touch = Array.from(event.touches).find((x) => x.identifier === press?.touch);
      if (!touch || event.touches.length !== 1) { end(); return; }
      if (!press.active) {
        if (movedBeyond(press.startX, press.startY, touch.clientX, touch.clientY, PRESS_SLOP_PX)) end();
        return;
      }
      // The step moves, not the canvas under it.
      event.preventDefault();
      event.stopPropagation();
      const zoom = latest.current.getZoom();
      press.at = { x: press.origin.x + (touch.clientX - press.startX) / zoom, y: press.origin.y + (touch.clientY - press.startY) / zoom };
      latest.current.onMove(press.id, press.at.x, press.at.y);
    };
    const onEnd = (event: TouchEvent) => {
      // No click after a long press, so the step's settings stay closed. The event goes on: d3-zoom must see its gesture end.
      if (press?.active && event.cancelable) event.preventDefault();
      end();
    };
    const onContextMenu = (event: Event) => { if (press) event.preventDefault(); };
    const options = { capture: true, passive: false };
    el.addEventListener('touchstart', onStart, options);
    el.addEventListener('touchmove', onMove, options);
    el.addEventListener('touchend', onEnd, options);
    el.addEventListener('touchcancel', onEnd, options);
    el.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      // Switched off mid-drag (the phone was turned): the lifted step is put down and saved.
      end();
      el.removeEventListener('touchstart', onStart, options);
      el.removeEventListener('touchmove', onMove, options);
      el.removeEventListener('touchend', onEnd, options);
      el.removeEventListener('touchcancel', onEnd, options);
      el.removeEventListener('contextmenu', onContextMenu, true);
    };
  }, [enabled, containerRef]);
}

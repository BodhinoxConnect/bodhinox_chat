'use client';

/**
 * A06 (135): "Which flow answers first", for admins. The live flows of one channel, grouped by kind of start (as published,
 * GET /api/flows/settings?flows=1), moved with the up and down buttons, or by dragging with a mouse. Saved in one step and
 * counts at once. When somebody else saved first, the new list shows and the change is made again.
 */
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { putFlowTools, type FlowToolsSettings } from '@/components/automation/flow-tools';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import type { OrderKind } from '@/lib/flows/flow-triggers';
import type { FlowSettings, LiveFlow } from '@/lib/flows/settings';
import { moveItem } from '@/lib/sequences/schedule';
import { cn } from '@/lib/utils';
import { ORDER_CHANNELS, orderGroups, orderToSave, placeGroup, wholeOrder, type OrderChannel } from './flow-order';

/** What the window opens on: a channel, and from a clash the kind of start it is about. */
export interface FlowOrderRequest { channel?: OrderChannel; kind?: OrderKind }
type Loaded = { stored: string[]; live: LiveFlow[] };

export function FlowOrderDialog({ request, onClose }: { request: FlowOrderRequest | null; onClose: () => void }) {
  const t = useTranslations('AutomationList.manage.order');
  const confirm = useConfirm();
  const dirty = useRef(false);
  // A save on its way cannot be taken back, so the window stays until its answer is there.
  const saving = useRef(false);
  const close = async () => {
    if (saving.current) return;
    if (dirty.current && !(await confirm({ title: t('discardTitle'), confirmLabel: t('discard'), destructive: true }))) return;
    dirty.current = false;
    onClose();
  };
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) void close(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-lg" data-testid="flow-order-dialog" data-support-area="automation.flow-order">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('desc')}</DialogDescription>
        </DialogHeader>
        {request && <OrderForm request={request} onDirty={(value) => { dirty.current = value; }} onSaving={(value) => { saving.current = value; }} onCancel={() => void close()}
          onSaved={() => { dirty.current = false; onClose(); }} />}
      </DialogContent>
    </Dialog>
  );
}

function OrderForm({ request, onDirty, onSaving, onCancel, onSaved }: { request: FlowOrderRequest; onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void; onCancel: () => void; onSaved: () => void }) {
  const t = useTranslations('AutomationList.manage.order');
  const tErrors = useTranslations('AutomationList.manage.errors');
  const tChannel = useTranslations('Inbox.channel');
  const tKind = useTranslations('Flows.listRow.triggerTypes');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [picked, setPicked] = useState<OrderChannel | null>(request.channel ?? null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** Also while the list loads again after a refusal: a move made then would be lost. */
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const [said, setSaid] = useState('');
  const dragged = useRef<{ kind: OrderKind; id: string } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const asked = request.kind;

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await authFetch('/api/flows/settings?flows=1', { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const settings = (await res.json()) as FlowToolsSettings;
        if (!live) return;
        const next = { stored: settings.flow_order, live: settings.live_flows ?? [] };
        setLoaded(next);
        setOrder(wholeOrder(next.stored, next.live));
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      } finally {
        if (live) setSaving(false);
      }
    })();
    return () => { live = false; };
  }, [attempt]);
  // From a clash: straight to the kind of start it is about.
  useEffect(() => {
    if (loaded && asked) body.current?.querySelector(`[data-order-kind="${asked}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [loaded, asked]);

  if (failed) return <InlineError message={t('loadError')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />;
  if (!loaded) return <p role="status" className="text-muted-foreground flex min-h-24 items-center justify-center gap-2"><Loader2 className="size-4 animate-spin" aria-hidden />{t('loading')}</p>;

  // The channel that was asked for stays, also without a live flow: another one's flows must not stand in for it.
  const channels = ORDER_CHANNELS.filter((channel) => channel === request.channel || channel === picked || orderGroups(order, loaded.live, channel).length > 0);
  const channel = picked ?? channels[0];
  const groups = channel ? orderGroups(order, loaded.live, channel) : [];
  const changed = order.join() !== wholeOrder(loaded.stored, loaded.live).join();

  const put = (flows: LiveFlow[], ids: string[], id: string) => {
    const next = placeGroup(order, ids);
    setOrder(next);
    onDirty(next.join() !== wholeOrder(loaded.stored, loaded.live).join());
    setProblem('');
    setSaid(t('moved', { name: flows.find((flow) => flow.id === id)?.name ?? '', position: ids.indexOf(id) + 1, total: ids.length }));
  };
  const move = (flows: LiveFlow[], index: number, offset: -1 | 1) => {
    const ids = flows.map((flow) => flow.id);
    if (index + offset < 0 || index + offset >= ids.length) { setSaid(t(offset < 0 ? 'isFirst' : 'isLast', { name: flows[index].name })); return; }
    put(flows, moveItem(ids, index, offset), ids[index]);
  };
  const drop = (kind: OrderKind, flows: LiveFlow[], index: number) => {
    const from = dragged.current;
    dragged.current = null;
    if (from?.kind !== kind || from.id === flows[index].id) return;
    const ids = flows.map((flow) => flow.id).filter((id) => id !== from.id);
    ids.splice(index, 0, from.id);
    put(flows, ids, from.id);
  };

  const save = async () => {
    setSaving(true);
    onSaving(true);
    setProblem('');
    const answer = await putFlowTools<FlowSettings>('settings', { flow_order: orderToSave(order, loaded.live), previous_order: loaded.stored });
    onSaving(false);
    if (answer.ok) { toast.success(t('saved')); onSaved(); return; }
    setProblem(tErrors(answer.error));
    // Somebody else's order, or a flow that is gone: the list as it is now.
    if (answer.error === 'order_changed' || answer.error === 'flow_not_found') { onDirty(false); setAttempt((n) => n + 1); return; }
    setSaving(false);
  };

  return (
    <>
      {channels.length > 0 && (
        <div role="group" aria-label={t('channel')} className="bg-muted flex w-fit max-w-full flex-wrap gap-0.5 rounded-xl p-[3px]">
          {channels.map((value) => (
            <button key={value} type="button" aria-pressed={value === channel} onClick={() => setPicked(value)}
              className={cn('inline-flex min-h-11 items-center gap-2 rounded-[9px] px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary sm:min-h-8',
                value === channel ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
              <ChannelGlyph channel={value} />{tChannel(value)}
            </button>
          ))}
        </div>
      )}
      <div ref={body} className="slim-scroll -mx-4 max-h-[min(50dvh,28rem)] space-y-4 overflow-y-auto px-4 py-1">
        {groups.length === 0 && <p className="text-muted-foreground py-6 text-center">{t('empty')}</p>}
        {groups.map(({ kind, flows }) => (
          <section key={kind} data-order-kind={kind} aria-labelledby={`flow-order-${kind}`}>
            <h3 id={`flow-order-${kind}`} className="text-foreground mb-1 text-[13px] font-semibold">{tKind(kind)}</h3>
            {kind === 'ig_comment' && flows.length > 1 && <p className="text-muted-foreground mb-1 text-xs">{t('commentNote')}</p>}
            <ol className="border-border bg-card divide-border divide-y overflow-hidden rounded-xl border">
              {flows.map((flow, index) => {
                const one = flows.length === 1;
                const arrow = (offset: -1 | 1) => {
                  const Icon = offset < 0 ? ArrowUp : ArrowDown;
                  const end = index + offset < 0 || index + offset >= flows.length;
                  // Not `disabled` at the end of the list: the button would lose the keyboard's place.
                  return (
                    <Button type="button" variant="ghost" size="icon" className="size-11 aria-disabled:opacity-40" aria-disabled={end || undefined}
                      aria-label={t(offset < 0 ? 'up' : 'down', { name: flow.name })} disabled={saving} onClick={() => move(flows, index, offset)}>
                      <Icon className="size-4" aria-hidden />
                    </Button>
                  );
                };
                return (
                  <li key={flow.id} data-order-flow={flow.id} draggable={!one && !saving}
                    onDragStart={(e) => { dragged.current = { kind, id: flow.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); }}
                    onDragEnd={() => { dragged.current = null; }}
                    onDragOver={(e) => { if (dragged.current?.kind === kind) e.preventDefault(); }}
                    onDrop={(e) => { e.preventDefault(); drop(kind, flows, index); }}
                    className="flex min-h-11 items-center gap-2 ps-3 pe-1">
                    {!one && <GripVertical className="text-muted-foreground size-4 shrink-0 cursor-grab pointer-coarse:hidden" aria-hidden />}
                    <span className="text-muted-foreground w-5 shrink-0 text-end text-xs tabular-nums" aria-hidden>{index + 1}</span>
                    <span className="text-foreground min-w-0 flex-1 py-1.5 break-words">{flow.name}</span>
                    {!one && <span className="flex shrink-0">{arrow(-1)}{arrow(1)}</span>}
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
        <p className="text-muted-foreground text-xs">{t('hint')}</p>
      </div>
      <p role="status" className="sr-only">{said}</p>
      {problem && <p role="alert" className="text-destructive text-[13px]">{problem}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>{t('cancel')}</Button>
        <Button type="button" focusableWhenDisabled className="aria-disabled:opacity-50" disabled={saving || !changed} onClick={() => void save()}>
          {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
        </Button>
      </DialogFooter>
    </>
  );
}

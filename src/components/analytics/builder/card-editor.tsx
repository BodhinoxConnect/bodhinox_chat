'use client';

/**
 * Builds or changes one chart of a dashboard: the real chart beside the form (above it on a phone). The two panes
 * scroll, never the window; its buttons stay in view.
 */

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { Loadable } from '@/components/analytics/insights/parts';
import { Viz } from '@/components/analytics/viz/viz';
import { useDirection } from '@/components/app-direction';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { nextIndex, SegmentedControl } from '@/components/ui/segmented-control';
import { useAuth } from '@/hooks/use-auth';
import { filtersFor, MEASURES, SOURCES, type MeasureId } from '@/lib/analytics/explore/catalogue';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import { dataFor, fitCard, shapeOf } from '@/lib/analytics/explore/dashboard-ops';
import type { ExploreAnswer } from '@/lib/analytics/explore/types';
import { misfit, VIZ_KINDS, type VizData, type VizKind, type VizShape } from '@/lib/analytics/viz';
import { cn } from '@/lib/utils';
import { drawnKind, isQuiet } from './card-view';
import { calcKey, EditorFields, Section, useLeaveGuard } from './editor-fields';
import { KindIcon } from './kind-menu';
import { MeasurePicker } from './measure-picker';
import { toViz } from './to-viz';
import { queryOf, questionKey, useExplore } from './use-explore';
import { useExploreWords, useVizFormat } from './words';

/** The first figure drawn, which a goal is set for. */
const goalOf = ({ measures, calc }: DashboardCard) => (calc?.only ? calcKey(calc) : measures[0]);

/** The card after one change of the form, with whatever no longer fits taken out. */
export function applyChange(card: DashboardCard, patch: Partial<DashboardCard>): DashboardCard {
  const next = { ...card, ...patch };
  // No figure is a moment on the way to another one; there is nothing to fit yet.
  if (!next.measures.length) return next;
  if (!next.measures.every((m) => SOURCES[MEASURES[m].source].filtered)) next.channel = null;
  const fitted = fitCard(next);
  // The server is not asked with a filter the figures do not know, so none may stay on show.
  const known = filtersFor(fitted.measures, fitted.group);
  const where = fitted.where.filter((f) => known.includes(f.group));
  // A goal belongs to the figure it was set for.
  return { ...fitted, where, target: goalOf(fitted) === goalOf(card) ? fitted.target : null };
}

/** What picking a type may change. The member's own is kept beside it, so the next type starts from that again. */
const dataOf = ({ measures, group, split, calc, channel, where, outlook, target }: DashboardCard) => ({ measures, group, split, calc, channel, where, outlook, target });
type OwnData = ReturnType<typeof dataOf>;

/** The card as `kind`, with data it can draw. Null when these figures cannot be shown that way. */
export function asKind(card: DashboardCard, kind: VizKind, shape?: VizShape): DashboardCard | null {
  const data = dataFor(card, kind, shape);
  if (!data) return null;
  const next = { ...card, kind };
  return (Object.keys(data) as (keyof typeof data)[]).every((key) => data[key] === card[key]) ? next : applyChange(next, data);
}

export function sameCard(a: DashboardCard, b: DashboardCard): boolean {
  return (Object.keys(a) as (keyof DashboardCard)[]).every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

export function CardEditor({ card, isNew, onSave, onClose }: {
  /** Null closes the window. */
  card: DashboardCard | null;
  isNew: boolean;
  onSave: (card: DashboardCard) => void;
  onClose: () => void;
}) {
  return card ? <Editor key={card.id} card={card} isNew={isNew} onSave={onSave} onClose={onClose} /> : null;
}

function Editor({ card, isNew, onSave, onClose }: { card: DashboardCard; isNew: boolean; onSave: (card: DashboardCard) => void; onClose: () => void }) {
  const t = useTranslations('Analytics.builder.editor');
  const words = useExploreWords();
  const { defaultCurrency } = useAuth();
  const [draft, setDraft] = useState(card);
  // The type the member chose. It comes back as soon as the figures fit it again.
  const [wanted, setWanted] = useState(card.kind);
  // What the last change of figures took away.
  const [lost, setLost] = useState<'group' | 'split' | null>(null);
  // The member's own data, while a picked type shows other data.
  const [own, setOwn] = useState<OwnData | null>(null);
  const [asking, setAsking] = useState(false);
  const [part, setPart] = useState<'data' | 'look'>('data');
  const searchRef = useRef<HTMLInputElement>(null);

  const has = draft.measures.length > 0;
  const dirty = !sameCard(card, draft);
  // The period before is always asked for, so its switch costs no request.
  const state = useExplore(has ? [queryOf(draft)] : [], { compare: true, enabled: has });
  const answer: ExploreAnswer | undefined = has ? state.answers[draft.id] : undefined;
  // While a new question is on its way the old answer stays, drawn as the card it was asked for.
  const [asked, setAsked] = useState<{ card: DashboardCard; answer: ExploreAnswer } | null>(null);
  if (answer && asked?.answer !== answer) setAsked({ card: draft, answer });
  const old = asked && has ? questionOf(asked.card) : null;
  // A calculation waits for the answer that has both of its figures.
  const { calc } = draft;
  const drawn = old && { ...draft, ...old, calc: calc && !old.split && old.measures.includes(calc.a) && old.measures.includes(calc.b) ? calc : null };
  const fresh = !!asked && has && questionKey(queryOf(asked.card)) === questionKey(queryOf(draft));
  const view = asked && drawn && asked.answer.status === 'ok' ? toViz(drawn, asked.answer, words, state.range?.range.days) : null;
  const quiet = !!view && isQuiet(draft.kind, view.data);
  const shape = !has ? null : view && fresh && !quiet ? view.shape : shapeOf(draft);
  const shown = shape && drawnKind({ ...draft, kind: wanted }, shape);

  useLeaveGuard(dirty);

  const change = (patch: Partial<DashboardCard>) => {
    const next = applyChange({ ...draft, kind: wanted }, patch);
    setDraft(next);
    if (Object.keys(patch).some((key) => key in dataOf(draft))) setOwn(null);
    if (!patch.measures && !patch.group && patch.split === undefined) return;
    setLost(next.group !== (patch.group ?? draft.group) ? 'group' : draft.split && !next.split && patch.split === undefined ? 'split' : null);
  };
  const as = (kind: VizKind) => (own ? asKind({ ...draft, ...own }, kind) : asKind(draft, kind, shape ?? undefined));
  const pickKind = (kind: VizKind) => {
    const next = as(kind);
    if (!next) return;
    const mine = own ?? dataOf(draft);
    setOwn(sameData(next, mine) ? null : mine);
    setLost(null);
    setWanted(kind);
    setDraft(next);
  };
  const requestClose = () => (dirty ? setAsking(true) : onClose());
  const colorOf = (id: MeasureId) => {
    const at = view && !drawn?.split && !drawn?.calc?.only ? (drawn?.measures.indexOf(id) ?? -1) : -1;
    return at < 0 ? undefined : view?.data.columns[at]?.color;
  };
  const changes = !own ? [] : [
    `${own.measures}` !== `${draft.measures}` && `${t('figures.title')}: ${draft.measures.map(words.measure).join(', ')}`,
    own.group !== draft.group && `${t('groupBy')}: ${draft.group === 'time' ? t('overTime') : words.group(draft.group)}`,
    own.split !== draft.split && `${t('splitBy')}: ${draft.split ? words.group(draft.split) : t('nothing')}`,
  ].filter((change) => typeof change === 'string');
  const title = has ? draft.title || words.cardTitle(draft) : t('newTitle');

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
        {/* On a touch screen the keyboard would cover the chart, so the search waits for a tap there. */}
        <DialogContent initialFocus={() => (isNew && !window.matchMedia('(pointer: coarse)').matches ? searchRef.current : true)} className="flex h-[min(94dvh,48rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
          <DialogHeader className="shrink-0 border-b border-separator px-5 py-3.5">
            <DialogTitle className="text-[17px] font-semibold">{isNew ? t('newTitle') : t('editTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('description')}</DialogDescription>
          </DialogHeader>

          <div className="slim-scroll flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
            <section aria-label={t('preview')} className="slim-scroll shrink-0 space-y-4 bg-foreground/[0.03] p-4 sm:p-5 lg:min-w-0 lg:flex-1 lg:shrink lg:overflow-y-auto">
              <div className={cn(GROUP_SURFACE, 'space-y-3 p-4')}>
                <h3 className="text-[15px] leading-5 font-semibold [overflow-wrap:anywhere]">{title}</h3>
                <div className="min-h-55" data-refreshing={(!!view && (state.refreshing || !fresh)) || undefined} aria-busy={state.loading || state.refreshing || undefined}>
                  {!has ? <Note text={t('noFigure')} /> : (
                    <Preview card={{ ...drawn ?? draft, kind: view && drawn ? drawnKind({ ...drawn, kind: draft.kind }, quiet ? shapeOf(drawn) : view.shape).kind : draft.kind }}
                      title={title} data={view?.data ?? null} quiet={quiet} answer={asked?.answer} failed={state.error} retry={state.retry} />
                  )}
                </div>
              </div>
              {shape && shown && (
                <KindRow kind={shown.kind} shape={shape} canPick={(kind) => !!as(kind)} onPick={pickKind}>
                  {changes.length > 0 && <p>{t('dataChanged', { kind: words.kind(wanted), changes: changes.join(' · ') })}</p>}
                  {shown.why && <p>{t('kindChanged', { kind: words.kind(shown.kind), wanted: words.kind(wanted), reason: words.misfit(shown.why) })}</p>}
                  {lost === 'group' && <p>{t('groupChanged', { group: words.group(draft.group) })}</p>}
                  {lost === 'split' && <p>{t('splitDropped')}</p>}
                </KindRow>
              )}
            </section>

            <div className="slim-scroll min-w-0 shrink-0 space-y-6 border-t border-separator p-4 sm:p-5 lg:w-[25rem] lg:overflow-y-auto lg:border-s lg:border-t-0">
              <SegmentedControl aria-label={t('parts.label')} value={part} onValueChange={setPart}
                options={[{ value: 'data', label: t('parts.data') }, { value: 'look', label: t('look') }]} />
              {/* Hidden, not gone: the open list and its search stay as they were. */}
              <div hidden={part !== 'data'}>
                <Section title={t('figures.title')}>
                  <MeasurePicker chosen={draft.measures} colorOf={colorOf} startOpen={isNew} searchRef={searchRef} onChange={(measures) => change({ measures })} />
                </Section>
              </div>
              <EditorFields part={part} draft={draft} currency={asked?.answer.currency ?? defaultCurrency} onChange={change} />
            </div>
          </div>

          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end border-separator bg-transparent px-5 py-3 max-sm:[&>button]:flex-1">
            <Button type="button" variant="outline" onClick={requestClose}>{t('cancel')}</Button>
            <Button type="button" disabled={!has} onClick={() => onSave({ ...draft, title: draft.title.trim() })}>{isNew ? t('add') : t('save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* The risky choice is red; Keep editing is the default. */}
      <ConfirmDialog open={asking} onOpenChange={setAsking} destructive title={t('discard.title')} body={t('discard.body')}
        cancelLabel={t('discard.keep')} confirmLabel={t('discard.confirm')} onConfirm={onClose} />
    </>
  );
}

/** The parts of a card the server is asked about. A calculation is worked out here, so it asks nothing. */
const questionOf = ({ measures, group, split, channel, where, outlook }: DashboardCard) => ({ measures, group, split, channel, where, outlook });

const sameData = (card: DashboardCard, own: OwnData) => sameCard(card, { ...card, ...own });

/** The chart, or the same words the page's cards say when there is none. */
function Preview({ card, title, data, quiet, answer, failed, retry }: {
  card: DashboardCard; title: string; data: VizData | null; quiet: boolean; answer: ExploreAnswer | undefined; failed: boolean; retry: () => void;
}) {
  const t = useTranslations('Analytics.builder.card');
  const format = useVizFormat(answer?.currency ?? null);
  const status = answer?.status;
  return (
    <Loadable loading={!answer && !failed} error={failed || status === 'error'} onRetry={retry} height="h-55">
      {!data ? <Note text={t(status === 'role' ? 'role' : status === 'locked' ? 'locked' : 'off')} hint={status === 'role' ? t('roleHint') : status === 'off' ? t('offHint') : undefined} />
        : quiet ? <Note text={t('empty')} hint={t('emptyHint')} />
          : <Viz kind={card.kind} label={title} data={data} format={format} height={220} values={card.values} legend={card.legend} target={card.target}
              lines={card.lines} share={card.share} cells={card.cells} split={card.split !== null} />}
    </Loadable>
  );
}

function Note({ text, hint }: { text: string; hint?: string }) {
  return (
    <div role="status" className="space-y-1 py-4 text-sm">
      <p className="font-medium">{text}</p>
      {hint && <p className="text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Every chart type as a picture with its name. One that these figures cannot be shown as can still be reached, to say why. */
export function KindRow({ kind, shape, canPick, onPick, children }: {
  kind: VizKind; shape: VizShape;
  /** The figures can be shown this way, if need be with other groups. */
  canPick: (kind: VizKind) => boolean;
  onPick: (kind: VizKind) => void;
  /** What the last choice changed. */
  children?: ReactNode;
}) {
  const t = useTranslations('Analytics.builder.editor');
  const words = useExploreWords();
  const rtl = useDirection() === 'rtl';
  const lineId = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  // The type under the finger or the focus.
  const [at, setAt] = useState<VizKind | null>(null);
  const why = at && !canPick(at) && misfit(at, shape);
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const key = rtl ? ({ ArrowRight: 'ArrowLeft', ArrowLeft: 'ArrowRight' }[event.key] ?? event.key) : event.key;
    const next = nextIndex(index, key, VIZ_KINDS.map(() => false));
    if (next === null) return;
    event.preventDefault();
    refs.current[next]?.focus();
    // Passing over a type with the arrows never changes the data; a click, Space or Enter does.
    if (!misfit(VIZ_KINDS[next], shape) && canPick(VIZ_KINDS[next])) onPick(VIZ_KINDS[next]);
  };
  return (
    <div className="space-y-2">
      {/* Above the types, where it is seen: on a phone their end is off the screen. */}
      <div className="space-y-0.5 px-1 text-[13px] text-muted-foreground">
        <h3 className="font-medium text-foreground">{t('kind')}</h3>
        <div role="status" className="min-h-5">
          {why ? <p id={lineId}><span className="font-medium text-foreground">{words.kind(at!)}</span> · {words.misfit(why)}</p> : children}
        </div>
      </div>
      <div role="radiogroup" aria-label={t('kind')} className="grid grid-cols-[repeat(auto-fill,minmax(5.25rem,1fr))] gap-1.5 lg:grid-cols-7" onBlur={() => setAt(null)}>
        {VIZ_KINDS.map((k, i) => {
          const off = !canPick(k);
          const on = k === kind;
          return (
            <button key={k} ref={(node) => { refs.current[i] = node; }} type="button" role="radio" aria-checked={on} aria-disabled={off || undefined}
              aria-describedby={off && k === at ? lineId : undefined} tabIndex={k === (at ?? kind) ? 0 : -1}
              onFocus={() => setAt(k)} onKeyDown={(e) => onKeyDown(e, i)}
              onClick={() => { setAt(k); if (!off) onPick(k); }}
              className={cn('flex min-h-16 min-w-0 flex-col items-center justify-center gap-1.5 rounded-xl border px-1 py-2 text-center text-xs leading-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50',
                on ? 'border-primary bg-primary/10 font-medium' : 'border-separator bg-grouped-surface',
                !on && (off ? 'text-muted-foreground' : 'hover:bg-muted'))}>
              <KindIcon kind={k} className={cn('size-5', on && 'text-primary', off && 'opacity-40')} />
              <span className="max-w-full [overflow-wrap:anywhere]">{words.kind(k)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

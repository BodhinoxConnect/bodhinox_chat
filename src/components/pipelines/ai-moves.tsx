'use client';

// v3.4-d: the steps along which the AI may move a lead (Manage pipeline), and the moves it made (the lead's panel).
// The section is hidden while the server says AI_DEAL_STAGES_ENABLED is off. The whole list is saved with the window's own Save.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { GitBranch, Plus, X } from 'lucide-react';
import { toast } from 'sonner';

import { ActivityRow } from '@/components/contacts/profile-section';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { DEAL_MOVES_PER_STAGE, MAX_DEAL_MOVE_WHEN, MAX_DEAL_MOVES, type DealMoveRule } from '@/lib/ai/deal-moves-contract';
import { authFetch } from '@/lib/auth/client';
import type { PipelineStage } from '@/types';

type Row = DealMoveRule & { key: number; added?: boolean };
type Stage = Pick<PipelineStage, 'id' | 'name'>;
export type MoveProblem = 'same' | 'duplicate' | 'fromLimit' | 'whenMissing';

let lastKey = 0;
const toRows = (moves: readonly DealMoveRule[]): Row[] => moves.map((move) => ({ ...move, key: ++lastKey }));
/** What is sent: the text as the server keeps it, and only the three known keys. */
const toMoves = (rows: readonly DealMoveRule[]): DealMoveRule[] =>
  rows.map(({ from_stage_id, to_stage_id, when }) => ({ from_stage_id, to_stage_id, when: when.replace(/\s+/g, ' ').trim() }));

/** What the server would refuse, per step; it answers without saying which one. */
export function moveProblems(moves: readonly DealMoveRule[]): (MoveProblem | null)[] {
  return moves.map((move, i) => {
    const before = moves.slice(0, i).filter((other) => other.from_stage_id === move.from_stage_id);
    if (move.from_stage_id === move.to_stage_id) return 'same';
    if (before.some((other) => other.to_stage_id === move.to_stage_id)) return 'duplicate';
    if (before.length >= DEAL_MOVES_PER_STAGE) return 'fromLimit';
    return move.when.trim() ? null : 'whenMissing';
  });
}

/** The step a new row starts with: from a stage to the next one when that is free, else the first free pair; null when there is none. */
export function nextMove(stages: readonly Stage[], moves: readonly DealMoveRule[]): DealMoveRule | null {
  if (moves.length >= MAX_DEAL_MOVES) return null;
  const open = stages.filter((stage) => moves.filter((move) => move.from_stage_id === stage.id).length < DEAL_MOVES_PER_STAGE);
  const free = (from: string, to?: string) => !!to && from !== to && !moves.some((move) => move.from_stage_id === from && move.to_stage_id === to);
  const pairs = [
    ...open.map((from) => [from.id, stages[stages.findIndex((stage) => stage.id === from.id) + 1]?.id] as const),
    ...open.flatMap((from) => stages.map((to) => [from.id, to.id] as const)),
  ];
  const pair = pairs.find(([from, to]) => free(from, to));
  return pair ? { from_stage_id: pair[0], to_stage_id: pair[1]!, when: '' } : null;
}

/** The steps of one pipeline while its window is open. `save` is true when there is nothing left to save. */
export function useAiMoves(pipelineId: string, open: boolean) {
  const t = useTranslations('Pipelines.aiMoves');
  const isAdmin = useCan('edit-settings');
  const mayAi = useFeature('ai.settings');
  const [saved, setSaved] = useState<DealMoveRule[] | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [failed, setFailed] = useState(false);
  const [checked, setChecked] = useState(false);
  const [refused, setRefused] = useState(false);
  const [turn, setTurn] = useState(0);
  const listRef = useRef<HTMLFieldSetElement>(null);

  const show = useCallback((moves: DealMoveRule[] | null) => { setSaved(moves); setRows(toRows(moves ?? [])); setChecked(false); }, []);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void (async () => {
      show(null);
      setFailed(false);
      setRefused(false);
      try {
        const res = await authFetch(`/api/pipelines/${encodeURIComponent(pipelineId)}/ai-moves`, { cache: 'no-store' });
        if (!live || res.status === 404) return;
        if (!res.ok) throw new Error();
        const answer = (await res.json()) as { available: boolean; moves: DealMoveRule[] };
        if (live) show(answer.available ? answer.moves : null);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => { live = false; };
  }, [open, pipelineId, turn, show]);

  const moves = toMoves(rows);
  const problems = moveProblems(moves);

  const save = async (): Promise<boolean> => {
    if (!saved || JSON.stringify(moves) === JSON.stringify(toMoves(saved))) return true;
    setChecked(true);
    const wrong = problems.findIndex(Boolean);
    if (wrong !== -1) {
      // The Save button is far from the step that is wrong.
      document.getElementById(`ai-move-${rows[wrong].key}-${problems[wrong] === 'whenMissing' ? 'when' : 'to'}`)?.focus();
      return false;
    }
    let status = 0;
    try {
      const res = await authFetch(`/api/pipelines/${encodeURIComponent(pipelineId)}/ai-moves`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moves }),
      });
      if (res.ok) {
        show(((await res.json()) as { moves: DealMoveRule[] }).moves);
        return true;
      }
      status = res.status;
    } catch { /* shown below */ }
    toast.error(t(status === 400 ? 'refused' : status === 403 ? 'readOnly' : status === 404 ? 'gone' : status === 429 ? 'rateLimited' : 'saveFailed'));
    // Not allowed, or no longer there: the rest of the window can still be saved.
    if (status === 403) { setRefused(true); show(saved); }
    if (status === 404) show(null);
    return false;
  };

  /** The server took the stage's steps along. */
  const stageRemoved = (stageId: string) => {
    const keep = (move: DealMoveRule) => move.from_stage_id !== stageId && move.to_stage_id !== stageId;
    setSaved((list) => list && list.filter(keep));
    setRows((list) => list.filter(keep));
  };

  return { shown: saved !== null, failed, retry: () => setTurn((n) => n + 1), rows, setRows, problems, checked, locked: !isAdmin || !mayAi || refused, listRef, save, stageRemoved };
}

export function AiMovesSection({ state, stages, disabled }: { state: ReturnType<typeof useAiMoves>; stages: readonly Stage[]; disabled: boolean }) {
  const t = useTranslations('Pipelines.aiMoves');
  if (state.failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
        {t('loadFailed')}
        <Button type="button" variant="link" className="min-h-11 px-0 sm:min-h-8" onClick={state.retry}>{t('retry')}</Button>
      </div>
    );
  }
  if (!state.shown) return null;
  const { rows, setRows, locked } = state;
  const off = disabled || locked;
  const options = stages.map((stage) => ({ value: stage.id, label: stage.name }));
  const patch = (key: number, next: Partial<DealMoveRule>) => setRows((list) => list.map((row) => (row.key === key ? { ...row, ...next } : row)));
  const next = nextMove(stages, rows);
  const remove = (key: number) => {
    setRows((list) => list.filter((row) => row.key !== key));
    // The button that had the focus is gone.
    state.listRef.current?.focus();
  };

  return (
    <div className="grid gap-2">
      <fieldset ref={state.listRef as RefObject<HTMLFieldSetElement>} tabIndex={-1} aria-describedby="ai-moves-help" data-testid="ai-moves"
        className="min-w-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <legend className="text-sm font-medium text-foreground">{t('title')}</legend>
        <div id="ai-moves-help" className="mt-1 space-y-1 text-xs text-muted-foreground">
          <p>{t('help')}</p>
          <p>{t('starts')}</p>
          <p>{t('limits')}</p>
          {locked && <p>{t('readOnly')}</p>}
        </div>
        {rows.length === 0 ? <p className="mt-2 rounded-2xl bg-muted/60 px-3 py-3 text-sm text-muted-foreground">{t('empty')}</p> : (
          <ul className="mt-2 divide-y divide-separator rounded-2xl bg-muted/60">
            {rows.map((row, i) => {
              const problem = state.problems[i];
              const error = problem && (problem !== 'whenMissing' || state.checked) ? t(problem, { max: DEAL_MOVES_PER_STAGE }) : null;
              const id = `ai-move-${row.key}`;
              const inWhen = problem === 'whenMissing';
              const stageSelect = (field: 'from_stage_id' | 'to_stage_id', part: 'from' | 'to') => (
                <div className="grid min-w-0 gap-1">
                  <Label htmlFor={`${id}-${part}`} className="text-xs text-muted-foreground">{t(part)}</Label>
                  <OptionSelect id={`${id}-${part}`} className="bg-card" value={row[field]} disabled={off} options={options}
                    invalid={!!error && !inWhen} aria-describedby={error && !inWhen ? `${id}-error` : undefined}
                    onValueChange={(value) => patch(row.key, { [field]: value })} />
                </div>
              );
              return (
                <li key={row.key} className="p-3">
                  <div role="group" aria-label={t('step', { n: i + 1 })} className="grid gap-2">
                    <div className="flex items-end gap-2">
                      <div className="grid min-w-0 flex-1 grid-cols-2 gap-2">
                        {stageSelect('from_stage_id', 'from')}
                        {stageSelect('to_stage_id', 'to')}
                      </div>
                      {!locked && (
                        <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-8" disabled={off}
                          aria-label={t('remove')} onClick={() => remove(row.key)}>
                          <X className="size-4" aria-hidden />
                        </Button>
                      )}
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor={`${id}-when`} className="text-xs text-muted-foreground">{t('when')}</Label>
                      {/* Grows with the text, so a long one can be read on a phone. */}
                      <Textarea id={`${id}-when`} dir="auto" rows={1} className="min-h-8 resize-none bg-card py-1 pointer-coarse:min-h-11 pointer-coarse:py-2"
                        value={row.when} maxLength={MAX_DEAL_MOVE_WHEN} disabled={off} placeholder={t('placeholder')} autoFocus={row.added}
                        aria-invalid={error && inWhen ? true : undefined} aria-describedby={error && inWhen ? `${id}-error` : undefined}
                        // One line only: Enter adds nothing, a pasted tab or line break becomes a space.
                        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault(); }}
                        onChange={(e) => patch(row.key, { when: e.target.value.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, ' ') })} />
                    </div>
                    {error && <p id={`${id}-error`} role="alert" className="text-xs font-medium text-destructive">{error}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      {!locked && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={off || !next}
            onClick={() => { if (next) setRows((list) => [...list, { ...next, key: ++lastKey, added: true }]); }}>
            <Plus aria-hidden /> {t('add')}
          </Button>
          <span className="text-xs text-muted-foreground tabular-nums">{t('count', { count: rows.length, max: MAX_DEAL_MOVES })}</span>
        </div>
      )}
    </div>
  );
}

/** One move by the AI in words; a stage that was deleted since has no name. */
export const aiMoveText = (t: ReturnType<typeof useTranslations<'Pipelines.aiMoves'>>, from: unknown, to: unknown): string =>
  typeof from === 'string' && typeof to === 'string' ? t('moved', { from, to }) : t('movedUnknown');

/** The AI's moves of one lead, newest first. Nothing without one, or when they cannot be read. */
export function DealAiMoves({ dealId }: { dealId: string }) {
  const t = useTranslations('Pipelines.aiMoves');
  const format = useFormatter();
  const [moves, setMoves] = useState<{ from: string | null; to: string | null; at: string }[]>([]);
  useEffect(() => {
    let live = true;
    authFetch(`/api/deals/${encodeURIComponent(dealId)}`, { cache: 'no-store' })
      .then(async (res) => { if (res.ok && live) setMoves(((await res.json()) as { deal?: { ai_moves?: typeof moves } }).deal?.ai_moves ?? []); })
      .catch(() => {});
    return () => { live = false; };
  }, [dealId]);
  if (!moves.length) return null;
  return (
    <section className="space-y-2" aria-labelledby="deal-ai-moves">
      <h3 id="deal-ai-moves" className="px-1 text-[13px] font-semibold text-foreground">{t('history')}</h3>
      <ul className="px-1">
        {moves.map((move, i) => (
          <ActivityRow key={`${move.at}-${i}`} icon={<GitBranch className="size-3.5" />} text={aiMoveText(t, move.from, move.to)}
            when={format.dateTime(new Date(move.at), { dateStyle: 'medium', timeStyle: 'short' })} />
        ))}
      </ul>
    </section>
  );
}

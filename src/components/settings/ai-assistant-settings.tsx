'use client';

/**
 * The "Goals for Instagram replies" editor in Settings › AI behaviour: up to 3 ordered goals for the
 * Instagram AI auto-reply (share a link, grow followers, capture a lead). FeaturesPanel mounts it and
 * saves with PUT /api/ai/settings.
 */

import { useState } from 'react';
import { ArrowDown, ArrowUp, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AUTO_REPLY_LEAD_FIELDS, autoReplyGoalsProblem } from '@/lib/ai/goal-rules';
import { AI_GOAL_LIMITS, AI_GOAL_TYPES, type AiGoal, type AiGoalType } from '@/lib/flows/types';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from './settings-row';

/** A new goal of the given type with empty fields (the form fills them in). */
export function blankGoal(type: AiGoalType): AiGoal {
  if (type === 'share_link') return { type, url: '' };
  if (type === 'grow_followers') return { type };
  return { type, fields: ['email'], on_refusal: 'continue' };
}

/** The goal types not used yet (each type once). */
export function unusedGoalTypes(goals: readonly AiGoal[]): AiGoalType[] {
  return AI_GOAL_TYPES.filter((type) => !goals.some((g) => g.type === type));
}

/** Moves the goal at `from` by `delta` places; an out-of-range move returns the list unchanged. */
export function moveGoal(goals: readonly AiGoal[], from: number, delta: -1 | 1): AiGoal[] {
  const to = from + delta;
  if (from < 0 || from >= goals.length || to < 0 || to >= goals.length) return [...goals];
  const next = [...goals];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function InstagramGoalsEditor({ initial, busy, onSave }: {
  initial: AiGoal[]; busy: boolean; onSave: (goals: AiGoal[]) => Promise<boolean>;
}) {
  const tg = useTranslations('AiSettings.instagramGoals');
  const [goals, setGoals] = useState<AiGoal[]>(initial);
  // Reset the draft only when the saved goals change, not on every other settings save.
  const initialJson = JSON.stringify(initial);
  const [syncedJson, setSyncedJson] = useState(initialJson);
  if (syncedJson !== initialJson) {
    setSyncedJson(initialJson);
    setGoals(initial);
  }
  const update = (index: number, goal: AiGoal) => setGoals((list) => list.map((g, i) => (i === index ? goal : g)));
  const unused = unusedGoalTypes(goals);
  const dirty = JSON.stringify(goals) !== initialJson;

  const save = async () => {
    const cleaned = goals.map((g): AiGoal => g.type === 'share_link'
      ? { type: 'share_link', url: g.url.trim(), ...(g.label?.trim() ? { label: g.label.trim() } : {}) }
      : g);
    if (autoReplyGoalsProblem(cleaned) !== null) {
      toast.error(tg('invalid'));
      return;
    }
    if (await onSave(cleaned)) toast.success(tg('saved'));
  };

  return (
    <SettingsGroup
      title={<span id="ai-instagram-goals-title">{tg('title')}</span>}
      footer={`${tg('description')} ${tg('onlyInstagram')}`}
      actionAt="row"
      action={
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy || !dirty} onClick={() => void save()}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {tg('save')}
        </Button>
      }
    >
      {goals.length === 0 && (
        <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center px-4 py-3 text-sm text-muted-foreground')}>{tg('empty')}</div>
      )}
      {goals.map((goal, index) => {
        const id = `ai-goal-${index}`;
        return (
          <div key={goal.type} role="group" aria-label={tg('goalLabel', { n: index + 1 })} className={SETTINGS_ROW_HAIRLINE}>
            <div className="flex min-h-11 flex-wrap items-center gap-2 px-4 pt-3 pb-1">
              <span className="text-sm font-semibold">{tg('goalLabel', { n: index + 1 })}</span>
              <label className="sr-only" htmlFor={`${id}-type`}>{tg('type')}</label>
              <Select value={goal.type} disabled={busy}
                onValueChange={(v) => { if (v) update(index, blankGoal(v as AiGoalType)); }}>
                <SelectTrigger id={`${id}-type`} className="min-h-11 sm:min-h-8">
                  <SelectValue>{(v: string) => tg(`types.${v as AiGoalType}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {[goal.type, ...unused].map((type) => <SelectItem key={type} value={type}>{tg(`types.${type}`)}</SelectItem>)}
                </SelectContent>
              </Select>
              <span className="ml-auto flex gap-1">
                <Button type="button" size="icon" variant="ghost" className="size-11 sm:size-9" aria-label={tg('moveUp')} disabled={busy || index === 0}
                  onClick={() => setGoals((list) => moveGoal(list, index, -1))}><ArrowUp className="size-4" aria-hidden="true" /></Button>
                <Button type="button" size="icon" variant="ghost" className="size-11 sm:size-9" aria-label={tg('moveDown')} disabled={busy || index === goals.length - 1}
                  onClick={() => setGoals((list) => moveGoal(list, index, 1))}><ArrowDown className="size-4" aria-hidden="true" /></Button>
                <Button type="button" size="icon" variant="ghost" className="size-11 text-destructive hover:text-destructive sm:size-9" aria-label={tg('remove')} disabled={busy}
                  onClick={() => setGoals((list) => list.filter((_, i) => i !== index))}><Trash2 className="size-4" aria-hidden="true" /></Button>
              </span>
              <p className="text-muted-foreground w-full text-xs">{tg(`typeHelp.${goal.type}`)}</p>
            </div>
            {goal.type === 'share_link' && (
              <>
                <SettingsRow label={tg('url')} htmlFor={`${id}-url`}>
                  <Input id={`${id}-url`} type="url" inputMode="url" value={goal.url} maxLength={2048} disabled={busy}
                    placeholder="https://" onChange={(e) => update(index, { ...goal, url: e.target.value })} />
                </SettingsRow>
                <SettingsRow label={tg('linkLabel')} htmlFor={`${id}-label`}>
                  <Input id={`${id}-label`} value={goal.label ?? ''} maxLength={80} disabled={busy}
                    onChange={(e) => update(index, { ...goal, label: e.target.value })} />
                </SettingsRow>
              </>
            )}
            {goal.type === 'capture_lead' && (
              <>
                <SettingsRow label={tg('fields')}>
                  <div role="group" aria-label={tg('fields')} className="flex flex-wrap gap-x-4 gap-y-1 sm:justify-end">
                    {AUTO_REPLY_LEAD_FIELDS.map((field) => (
                      <label key={field} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-8">
                        <Checkbox checked={goal.fields.includes(field)} disabled={busy}
                          onCheckedChange={(checked: boolean) => update(index, {
                            ...goal,
                            fields: checked
                              ? [...goal.fields.filter((f) => f !== field), field].slice(0, AI_GOAL_LIMITS.leadFields)
                              : goal.fields.filter((f) => f !== field),
                          })} />
                        {tg(`fieldNames.${field}`)}
                      </label>
                    ))}
                  </div>
                </SettingsRow>
                <SettingsRow label={tg('onRefusal')}>
                  <SegmentedControl aria-label={tg('onRefusal')} value={goal.on_refusal}
                    onValueChange={(v) => { if (!busy) update(index, { ...goal, on_refusal: v }); }}
                    options={[
                      { value: 'continue', label: tg('refusalContinue'), disabled: busy },
                      { value: 'handoff', label: tg('refusalHandoff'), disabled: busy },
                    ]} />
                </SettingsRow>
              </>
            )}
          </div>
        );
      })}
      {goals.length < AI_GOAL_LIMITS.goals && unused.length > 0 && (
        <GroupedListRow
          leading={<Plus className="size-4 text-primary" aria-hidden="true" />}
          title={<span className="text-primary">{tg('add')}</span>}
          onClick={busy ? undefined : () => setGoals((list) => [...list, blankGoal(unused[0])])}
        />
      )}
    </SettingsGroup>
  );
}

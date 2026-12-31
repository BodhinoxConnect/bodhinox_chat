'use client';

// Under "Lead scoring" on the AI page (v3.4-a): the workspace's own scoring rules, at most five plain sentences with points, and how the
// score is counted. Hidden while the server says AI_HOT_LEADS_ENABLED is off. Saved as one list from the page's Save bar.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { ChevronDown, Plus, X } from 'lucide-react';
import { toast } from 'sonner';

import { useSettingsDraft } from '@/components/settings/settings-draft';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  MAX_LEAD_RULE_POINTS, MAX_LEAD_RULE_TEXT, MAX_LEAD_RULES, MAX_LEAD_RULES_EFFECT, MIN_LEAD_RULE_TEXT, type LeadRule,
} from '@/lib/ai/assess/lead-rules-contract';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { SUB_ROW } from './rewrite-settings';

const ENDPOINT = '/api/ai/lead-rules';
type Reason = 'deployment_off' | 'feature_off' | 'not_configured' | 'quota' | 'no_permission';
interface Answer { available: boolean; assessment: 'on' | Reason; hot_from: number; rules: LeadRule[] }
type Row = LeadRule & { key: number; added?: boolean };

const EXAMPLES = [['budget', 10], ['date', 10], ['quantity', 10], ['onlyPrice', -10]] as const;
/** The built-in points of computeLeadScore (src/lib/ai/assess/classify.ts); lead-rules.test.tsx compares them. */
export const BUILT_IN_POINTS = {
  start: 10, purchase_intent: 25, booking_intent: 20, asked_price: 15, timeline_mentioned: 10, budget_mentioned: 10, decision_maker: 5,
  openDeal: 10, wroteDay: 10, wroteWeek: 5, messages15: 10, messages5: 5, complaint: -15,
} as const;
const OWN_LABEL = ['start', 'openDeal', 'wroteDay', 'wroteWeek', 'messages15', 'messages5'] as const;
const isOwn = (key: string): key is (typeof OWN_LABEL)[number] => (OWN_LABEL as readonly string[]).includes(key);
const POINTS = Array.from({ length: MAX_LEAD_RULE_POINTS * 2 + 1 }, (_, i) => MAX_LEAD_RULE_POINTS - i).filter((n) => n !== 0);

let lastKey = 0;
const toRows = (rules: readonly LeadRule[]): Row[] => rules.map((rule) => ({ ...rule, key: ++lastKey }));
/** What is sent: the sentence as the server keeps it, and only the three known keys. */
const toRules = (rows: readonly LeadRule[]): LeadRule[] =>
  rows.map(({ text, points, enabled }) => ({ text: text.replace(/\s+/g, ' ').trim(), points, enabled }));
const problemOf = (text: string): 'short' | 'long' | null => {
  const length = [...text].length;
  return length < MIN_LEAD_RULE_TEXT ? 'short' : length > MAX_LEAD_RULE_TEXT ? 'long' : null;
};

export function LeadRules({ assessmentOn }: { /** The workspace's lead scoring switch in the row above. */ assessmentOn: boolean }) {
  const t = useTranslations('AiStudio.leadRules');
  const ts = useTranslations('AiSettings.status');
  const tSignal = useTranslations('AiAssessment.signals');
  const format = useFormatter();
  const [view, setView] = useState<Answer | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState(false);
  const [locked, setLocked] = useState(false);
  const listRef = useRef<HTMLFieldSetElement>(null);
  const loaded = useRef(false);

  const load = useCallback(async (current: () => boolean = () => true) => {
    try {
      const res = await authFetch(ENDPOINT, { cache: 'no-store' });
      // 403: this member may not see the rules (the page itself refuses them too).
      if (res.status === 403) return;
      if (!res.ok) throw new Error();
      const answer = (await res.json()) as Answer;
      if (!current()) return;
      setFailed(false);
      // Read again after the switch above changed: only the state of the assessment, never over what is being typed.
      if (loaded.current) setView((old) => old && { ...old, available: answer.available, assessment: answer.assessment });
      else {
        loaded.current = true;
        setView(answer);
        setRows(toRows(answer.rules));
      }
    } catch {
      if (current() && !loaded.current) setFailed(true);
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    void load(() => !cancelled);
    return () => { cancelled = true; };
  }, [load, assessmentOn]);

  const rules = toRules(rows);
  const dirty = !!view?.available && JSON.stringify(rules) !== JSON.stringify(toRules(view.rules));

  const save = async () => {
    setChecked(true);
    const wrong = rules.findIndex((rule) => problemOf(rule.text));
    if (wrong !== -1) {
      // The Save bar is far from the sentence that is wrong.
      listRef.current?.querySelector<HTMLTextAreaElement>(`#lead-rule-${rows[wrong].key}`)?.focus();
      return;
    }
    setSaving(true);
    try {
      const res = await authFetch(ENDPOINT, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rules }) });
      if (res.ok) {
        const answer = (await res.json()) as Answer;
        setView(answer);
        setRows(toRows(answer.rules));
        setChecked(false);
        toast.success(t('saved'));
        return;
      }
      if (res.status === 403) setLocked(true);
      toast.error(t(res.status === 403 ? 'readOnly' : res.status === 404 ? 'gone' : res.status === 429 ? 'rateLimited' : res.status === 400 ? 'refused' : 'saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  useSettingsDraft('ai:lead-rules', {
    dirty, saving, save, discard: () => { setRows(toRows(view?.rules ?? [])); setChecked(false); },
  });

  if (failed) return <div className={SUB_ROW}><InlineError message={t('loadFailed')} onRetry={() => void load()} /></div>;
  if (!view?.available) return null;

  const points = (n: number) => format.number(n, { signDisplay: 'always' });
  const patch = (key: number, next: Partial<LeadRule>) => setRows((list) => list.map((row) => (row.key === key ? { ...row, ...next } : row)));
  const add = (text: string, value: number) => setRows((list) => (list.length < MAX_LEAD_RULES
    ? [...list, { text, points: value, enabled: true, key: ++lastKey, added: true }] : list));
  const remove = (key: number) => {
    setRows((list) => list.filter((row) => row.key !== key));
    // The button that had the focus is gone.
    listRef.current?.focus();
  };
  const off = saving || locked;
  const examples = EXAMPLES.map(([key, value]) => ({ key, value, text: t(`examples.${key}`) })).filter(({ text }) => !rules.some((rule) => rule.text === text));
  // The switch above answers at once; the rest is what the server said last.
  const reason: Reason | null = view.assessment === 'deployment_off' || view.assessment === 'not_configured' ? view.assessment
    : !assessmentOn ? 'feature_off' : view.assessment === 'on' || view.assessment === 'feature_off' ? null : view.assessment;

  return (
    <div className={cn(SUB_ROW, 'space-y-2')}>
      <fieldset ref={listRef} tabIndex={-1} aria-describedby="lead-rules-help" className="min-w-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <legend className="text-body font-medium">{t('title')}</legend>
        <p id="lead-rules-help" className="text-footnote text-muted-foreground">
          {t('help', { max: MAX_LEAD_RULES, effect: MAX_LEAD_RULES_EFFECT })} {t('hotFrom', { score: view.hot_from })}
        </p>
        {reason && (
          <p role="status" className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-footnote text-amber-800 dark:text-amber-200">
            {reason === 'deployment_off' ? ts('deploymentOff') : reason === 'not_configured' ? ts('notConfigured') : t(`off.${reason}`)}
          </p>
        )}
        {locked && <p className="mt-2 text-footnote text-muted-foreground">{t('readOnly')}</p>}
        {rows.length > 0 && (
          <ul className="mt-2 space-y-3">
            {rows.map((row, i) => {
              const problem = problemOf(rules[i].text);
              const error = problem === 'long' || (problem && checked)
                ? t(problem === 'long' ? 'tooLong' : 'tooShort', { min: MIN_LEAD_RULE_TEXT, max: MAX_LEAD_RULE_TEXT, n: [...rules[i].text].length }) : null;
              const id = `lead-rule-${row.key}`;
              return (
                <li key={row.key}>
                  <div className="flex flex-wrap items-start gap-2">
                    {/* Grows with the sentence, so a long one can be read on a phone. */}
                    <Textarea id={id} dir="auto" rows={1} className="min-h-8 min-w-52 flex-1 resize-none bg-muted py-1 pointer-coarse:min-h-11 pointer-coarse:py-2" aria-label={t('ruleLabel', { n: i + 1 })} placeholder={t('placeholder')}
                      value={row.text} disabled={off} autoFocus={row.added && !row.text} aria-invalid={error ? true : undefined}
                      aria-describedby={error ? `${id}-error` : undefined}
                      // One line only: Enter adds nothing, a pasted tab or line break becomes a space.
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault(); }}
                      onChange={(e) => patch(row.key, { text: e.target.value.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, ' ') })} />
                    <div className="ms-auto flex items-center gap-2">
                      <OptionSelect className="w-20" aria-label={t('pointsLabel', { n: i + 1 })} value={String(row.points)} disabled={off}
                        onValueChange={(value) => patch(row.key, { points: Number(value) })}
                        options={POINTS.map((n) => ({ value: String(n), label: points(n) }))} />
                      <Switch checked={row.enabled} disabled={off} aria-label={t('enabledLabel', { n: i + 1 })}
                        onCheckedChange={(enabled: boolean) => patch(row.key, { enabled })} />
                      <Button type="button" variant="ghost" size="icon" className="size-11 text-muted-foreground sm:size-8" disabled={off}
                        aria-label={t('remove', { n: i + 1 })} onClick={() => remove(row.key)}>
                        <X className="size-4" aria-hidden />
                      </Button>
                    </div>
                  </div>
                  {error && <p id={`${id}-error`} role="alert" className="mt-1 text-footnote font-medium text-destructive">{error}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      {!locked && rows.length < MAX_LEAD_RULES ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={off} onClick={() => add('', 10)}>
            <Plus className="size-3.5" aria-hidden /> {t('add')}
          </Button>
          {examples.map(({ key, value, text }) => (
            <button key={key} type="button" disabled={off} onClick={() => add(text, value)}
              className="min-h-11 rounded-full bg-primary/10 px-3 text-start text-footnote font-medium text-primary transition-colors duration-150 hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 sm:min-h-7">
              {t('example', { text, points: points(value) })}
            </button>
          ))}
        </div>
      ) : !locked && <p className="text-footnote text-muted-foreground">{t('full', { max: MAX_LEAD_RULES })}</p>}
      <details className="group/points">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-md text-footnote font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:min-h-7 [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-4 transition-transform group-open/points:rotate-180 motion-reduce:transition-none" aria-hidden /> {t('builtInTitle')}
        </summary>
        <ul className="grid gap-x-6 text-footnote text-muted-foreground sm:grid-cols-2">
          {Object.entries(BUILT_IN_POINTS).map(([key, value]) => (
            <li key={key} className="flex justify-between gap-3 py-0.5">
              <span>{isOwn(key) ? t(`builtIn.${key}`) : tSignal(key as 'asked_price')}</span>
              <span className="tabular-nums">{points(value)}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

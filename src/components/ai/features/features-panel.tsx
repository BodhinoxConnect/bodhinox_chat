'use client';

// Settings › AI behaviour (admins with 'ai.settings'): the feature
// switches (suggested replies, summaries, lead scoring, auto-labelling,
// translation with the team language and automatic translation (v3.4-c), Polish with its brand tone and saved
// prompts while the deployment offers it, voice note transcripts likewise, route to
// staff, the scoring rules of leads under lead scoring (v3.4-a), contact details from call transcripts with the fields to look for, AI orders for goods that ship while the deployment offers them, business insights),
// the monthly token budget group (used of limit, state, reset date, limit
// presets, "pause the AI when the budget is used up") and where this month's
// tokens went. Saves through PUT /api/ai/settings; reads GET /api/ai/budget.
// The holding message editor follows; the Instagram goals editor stays below
// when the workspace uses Instagram.

import { Fragment, useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  BarChart3, FileText, Globe, MessageSquare, Mic, Pencil, Phone, ShieldCheck, ShoppingBag, Star, Tag, Wand2,
} from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { AppIcon } from '@/components/ai/kit/app-icon';
import { GROUP_SURFACE, Meter, ROW_HAIRLINE, SectionHead, SplitBar, type SplitPart } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { groupedControl } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { InlineError } from '@/components/ui/inline-error';
import { RunOut } from '../run-out';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { InstagramGoalsEditor } from '@/components/settings/ai-assistant-settings';
import type { TileTone } from '@/components/settings/settings-sections';
import { HoldingMessageEditor } from '@/components/ai/holding-message-editor';
import type { AutoTranslateOverview } from '@/lib/ai/auto-translate';
import type { AiGoal } from '@/lib/flows/types';
import { cn } from '@/lib/utils';
import { AutoTranslateSettings } from './auto-translate-settings';
import { CallDetailFields } from './call-detail-fields';
import { LeadRules } from './lead-rules';
import { RewriteSettings, SUB_ROW } from './rewrite-settings';
import { LIMIT_PRESETS, parseLimit, TEAM_LANGUAGES, usedPct, visibleFeatures, type FeatureKey, type SettingKey } from './features-view';

interface SettingsView {
  settings: Record<SettingKey, boolean> & {
    monthly_token_cap: number | null; pause_at_cap: boolean; translation_language: string; instagram_goals?: AiGoal[];
    holding_message?: string | null; rewrite_brand_tone?: string | null; call_detail_fields?: string[];
    auto_translate_enabled?: boolean; auto_translate_daily_limit?: number;
  };
  deployment_enabled: boolean;
  configured: boolean;
  /** The standard holding message in the workspace language. */
  holding_message_default: string;
  /** AI_REWRITE_ENABLED is on for this deployment. */
  rewrite_available?: boolean;
  /** VOICE_TRANSCRIPTS_ENABLED is on and a speech-to-text provider is set up. */
  transcripts_available?: boolean;
  /** AI_ORDER_TAKING_ENABLED is on for this deployment (left-d). */
  goods_orders_available?: boolean;
  /** AI_CONTACT_DETAILS_V2_ENABLED is on for this deployment (v3.4-b). */
  call_details_available?: boolean;
  /** Only while AI_AUTO_TRANSLATE_ENABLED is on for this deployment (v3.4-c). */
  auto_translate?: AutoTranslateOverview;
}

interface BudgetView {
  used: number; cap: number | null; plan_limit: number | null; limit: number | null; pause_at_cap: boolean;
  resets_at: string; by_mode: { mode: string; tokens: number }[]; state: 'ok' | 'warn' | 'over' | 'none';
  runs_out_at: string | null;
}

const ICONS: Record<FeatureKey, { icon: typeof Tag; tone: TileTone }> = {
  suggest: { icon: MessageSquare, tone: 'blue' }, summary: { icon: FileText, tone: 'indigo' }, assess: { icon: Star, tone: 'orange' },
  label: { icon: Tag, tone: 'purple' }, translate: { icon: Globe, tone: 'teal' }, rewrite: { icon: Wand2, tone: 'pink' },
  transcribe: { icon: Mic, tone: 'red' }, callDetails: { icon: Phone, tone: 'blue' }, route: { icon: ShieldCheck, tone: 'green' }, goodsOrders: { icon: ShoppingBag, tone: 'gray' },
  insights: { icon: BarChart3, tone: 'brown' },
};
/** Colours for the biggest modes in Where tokens went, biggest first. */
const USAGE_TONES: TileTone[] = ['blue', 'indigo', 'orange', 'teal', 'pink'];
/** Usage modes that belong to a feature switch (for the "off" note in Where tokens went). */
const MODE_SETTING: Record<string, SettingKey> = {
  suggest: 'suggestions_enabled', summary: 'summaries_enabled', assess: 'assessment_enabled', insights: 'insights_enabled',
  label: 'labelling_enabled', translate: 'translation_enabled', rewrite: 'rewrite_enabled', transcribe: 'transcripts_enabled',
  call_details: 'call_details_enabled',
};
const NO_GOALS: AiGoal[] = [];
const NO_FIELDS: string[] = [];

export function FeaturesPanel({ onOpenSetup }: { onOpenSetup: () => void }) {
  const t = useTranslations('AiStudio');
  const ts = useTranslations('AiSettings');
  const format = useFormatter();
  const [view, setView] = useState<SettingsView | null>(null);
  const [budget, setBudget] = useState<BudgetView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editingLimit, setEditingLimit] = useState(false);
  const [limitText, setLimitText] = useState('');
  const [limitError, setLimitError] = useState<string | null>(null);
  const channels = useWorkspaceChannels();
  const instagram = channels.data?.enabled.includes('instagram') === true;

  const loadBudget = useCallback(async () => {
    try {
      const res = await authFetch('/api/ai/budget', { cache: 'no-store' });
      if (res.ok) setBudget(await res.json());
    } catch { /* the card shows its loading state */ }
  }, []);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/ai/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setView(await res.json());
      void loadBudget();
    } catch {
      setFailed(true);
    }
  }, [loadBudget]);
  useEffect(() => { void load(); }, [load]);

  const save = async (patch: Record<string, unknown>, message?: string): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
      if (!res.ok) throw new Error();
      setView(await res.json());
      if (message) toast.success(message);
      void loadBudget();
      return true;
    } catch {
      toast.error(t('common.failed'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveLimit = async (raw: string) => {
    const parsed = parseLimit(raw);
    if (!parsed.ok) { setLimitError(t(`budget.errors.${parsed.error}`)); return; }
    setLimitError(null);
    if (await save({ monthly_token_cap: parsed.value }, t('budget.saved', { n: format.number(parsed.value) }))) setEditingLimit(false);
  };

  if (failed) {
    return (
      <InlineError message={t('common.loadFailed')} onRetry={() => void load()} />
    );
  }
  if (!view) return <PageLoading rows={5} />;

  const s = view.settings;
  const features = visibleFeatures(view.rewrite_available === true, view.transcripts_available === true, view.goods_orders_available === true,
    view.call_details_available === true);
  const onCount = features.filter((f) => s[f.setting]).length;
  const pct = budget ? usedPct(budget.used, budget.limit) : 0;
  const stateDot = { ok: 'bg-[var(--tile-green)]', warn: 'bg-[var(--tile-orange)]', over: 'bg-[var(--tile-red)]', none: 'bg-[var(--tile-gray)]' } as const;
  // The biggest few modes get their own colour; the rest share gray.
  const ranked = budget ? [...budget.by_mode].sort((a, b) => b.tokens - a.tokens).map((r) => r.mode) : [];
  const usageParts: SplitPart[] = (budget?.by_mode ?? []).map((r) => {
    const setting = MODE_SETTING[r.mode];
    return {
      key: r.mode,
      label: <>{t(`usage.modes.${r.mode}`)}{setting && !s[setting] && <span className="text-muted-foreground"> {t('usage.off')}</span>}</>,
      value: r.tokens,
      color: `var(--tile-${USAGE_TONES[ranked.indexOf(r.mode)] ?? 'gray'})`,
      text: format.number(r.tokens),
    };
  });
  const linkClass = 'text-primary underline-offset-2 hover:underline';

  return (
    <section className="min-w-0 space-y-6" aria-labelledby="ai-features-title">
      {(!view.deployment_enabled || !view.configured) && (
        <p role="status" className="rounded-group bg-amber-500/10 px-4 py-2.5 text-subhead text-amber-800 dark:text-amber-200">
          {!view.deployment_enabled ? ts('status.deploymentOff') : ts('status.notConfigured')}
        </p>
      )}
      <SectionHead id="ai-features-title" title={t('features.title')} body={t('features.body')}
        action={<span className="text-subhead text-muted-foreground tabular-nums">{t('features.onCount', { on: onCount, total: features.length })}</span>} />
      <div className="grid grid-cols-1 gap-6">
        <div className={cn(GROUP_SURFACE, 'overflow-hidden')}>
          {features.map(({ key, setting }) => {
            const name = t(`features.items.${key}.name`);
            return (
              <Fragment key={key}>
                <div className={cn(ROW_HAIRLINE, 'not-first:before:start-14 flex items-start gap-3 px-4 py-3')}>
                  <AppIcon icon={ICONS[key].icon} tone={ICONS[key].tone} />
                  <div className="mt-0.5 min-w-0 flex-1">
                    <strong className="block text-body font-medium" id={`feature-${key}`}>{name}</strong>
                    <p className="mt-0.5 text-subhead text-muted-foreground">{t(`features.items.${key}.desc`)}</p>
                  </div>
                  <Switch className="mt-1" checked={s[setting]} disabled={busy} aria-labelledby={`feature-${key}`}
                    onCheckedChange={(v: boolean) => void save({ [setting]: v }, t(v ? 'features.turnedOn' : 'features.turnedOff', { name }))} />
                </div>
                {/* Shown also while lead scoring is off: it says so itself. */}
                {key === 'assess' && <LeadRules assessmentOn={s.assessment_enabled} />}
                {key === 'translate' && s.translation_enabled && (
                  <div className={cn(SUB_ROW, 'flex min-h-11 flex-wrap items-center justify-between gap-2')}>
                    <span id="ai-team-language-label" className="text-body">{t('features.teamLanguage')}</span>
                    <Select value={s.translation_language} disabled={busy}
                      onValueChange={(v) => { if (v) void save({ translation_language: v }, t('features.languageSaved', { language: t(`languages.${v}`) })); }}>
                      <SelectTrigger aria-labelledby="ai-team-language-label" className={cn(groupedControl, 'min-h-11 w-auto pe-0 text-[15px] text-muted-foreground sm:min-h-8')}>
                        <SelectValue>{(v: string) => t(`languages.${v}`)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {TEAM_LANGUAGES.map((l) => <SelectItem key={l} value={l}>{t(`languages.${l}`)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {key === 'translate' && view.auto_translate && (
                  <AutoTranslateSettings overview={view.auto_translate} translationOn={s.translation_enabled} on={s.auto_translate_enabled === true}
                    dailyLimit={s.auto_translate_daily_limit ?? 500} busy={busy} onSave={save} />
                )}
                {key === 'rewrite' && s.rewrite_enabled && (
                  <RewriteSettings brandTone={s.rewrite_brand_tone ?? null} busy={busy}
                    onSaveTone={(v) => save({ rewrite_brand_tone: v }, t(v === null ? 'rewrite.settings.toneCleared' : 'rewrite.settings.toneSaved'))} />
                )}
                {key === 'callDetails' && s.call_details_enabled && (
                  <CallDetailFields value={s.call_detail_fields ?? NO_FIELDS} busy={busy}
                    onSave={(fields) => save({ call_detail_fields: fields }, t('callDetails.saved'))} />
                )}
              </Fragment>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <section className="flex flex-col gap-1.5" aria-labelledby="ai-budget-title">
            <div className={cn(GROUP_SURFACE, 'overflow-hidden')}>
              <div className="flex flex-col gap-2 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <h2 id="ai-budget-title" className="text-headline">{t('budget.title')}</h2>
                  {budget && (
                    <span className="flex items-center gap-1.5 text-subhead text-muted-foreground">
                      <span aria-hidden className={cn('size-2 rounded-full', stateDot[budget.state])} />
                      {t(`budget.states.${budget.state}`)}
                    </span>
                  )}
                </div>
                {!budget ? <div role="status" aria-label={t('common.loading')} className="space-y-2"><div className="h-7 w-40 animate-pulse rounded-md bg-muted" /><div className="h-2 w-full animate-pulse rounded-full bg-muted" /></div> : (
                  <>
                    <p className="tabular-nums">
                      <strong className="text-[28px] leading-tight font-bold tracking-tight">{format.number(budget.used)}</strong>{' '}
                      <span className="text-body text-muted-foreground">{budget.limit === null ? t('budget.usedNoLimit') : t('budget.ofLimit', { limit: format.number(budget.limit) })}</span>
                    </p>
                    {budget.limit !== null && <Meter pct={pct} label={t('budget.barLabel')} />}
                    <div className="flex flex-wrap justify-between gap-2 text-footnote text-muted-foreground">
                      {budget.limit !== null && <span className="tabular-nums">{t('budget.pct', { n: pct })}</span>}
                      <span>{t('budget.resets', { date: format.dateTime(new Date(budget.resets_at), { day: 'numeric', month: 'short' }) })}</span>
                    </div>
                    <RunOut at={budget.runs_out_at} text={(date) => t('budget.runsOut', { date })} />
                    {budget.state === 'over' && (
                      <p className="text-subhead text-amber-800 dark:text-amber-200">
                        {budget.cap !== null && !s.pause_at_cap && (budget.plan_limit === null || budget.used < budget.plan_limit) ? t('budget.overNote') : t('budget.pausedNote')}
                      </p>
                    )}
                    {budget.plan_limit !== null && <p className="text-footnote text-muted-foreground">{t('budget.planLimit', { n: format.number(budget.plan_limit) })}</p>}
                  </>
                )}
              </div>
              {budget && (
                <>
                  {editingLimit ? (
                    <form className={cn(ROW_HAIRLINE, 'flex flex-col gap-2.5 px-4 py-3')} noValidate onSubmit={(e) => { e.preventDefault(); void saveLimit(limitText); }}>
                      <div className="space-y-1">
                        <Label htmlFor="ai-limit">{t('budget.limitLabel')}</Label>
                        <Input id="ai-limit" inputMode="numeric" value={limitText} autoFocus aria-invalid={limitError ? true : undefined}
                          className={cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2 tabular-nums md:text-[15px]')}
                          onChange={(e) => setLimitText(e.target.value)} />
                        {limitError && <p className="text-footnote font-medium text-destructive" role="alert">{limitError}</p>}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {LIMIT_PRESETS.map((n) => (
                          <button key={n} type="button" onClick={() => setLimitText(String(n))}
                            className="min-h-11 rounded-full bg-primary/10 px-3 text-footnote font-medium text-primary transition-colors duration-150 hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:min-h-7">
                            {t('budget.preset', { n: n / 1_000_000 })}
                          </button>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" size="sm" disabled={busy}>{t('budget.saveLimit')}</Button>
                        {s.monthly_token_cap !== null && (
                          <Button type="button" size="sm" variant="outline" disabled={busy}
                            onClick={async () => { if (await save({ monthly_token_cap: null }, t('budget.removed'))) setEditingLimit(false); }}>{t('budget.removeLimit')}</Button>
                        )}
                        <Button type="button" size="sm" variant="ghost" onClick={() => { setEditingLimit(false); setLimitError(null); }}>{t('common.cancel')}</Button>
                      </div>
                    </form>
                  ) : (
                    <div className={ROW_HAIRLINE}>
                      <button type="button" onClick={() => { setLimitText(s.monthly_token_cap ? String(s.monthly_token_cap) : ''); setEditingLimit(true); }}
                        className="flex min-h-11 w-full items-center gap-2 px-4 py-2.5 text-start text-body text-primary transition-colors duration-150 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50">
                        <Pencil aria-hidden className="size-4 shrink-0" />{s.monthly_token_cap === null ? t('budget.setLimit') : t('budget.change')}
                      </button>
                    </div>
                  )}
                  <div className={cn(ROW_HAIRLINE, 'flex items-start justify-between gap-3 px-4 py-3')}>
                    <span className="min-w-0">
                      <strong className="block text-body font-medium" id="ai-pause-label">{t('budget.pause')}</strong>
                      <small className="mt-0.5 block text-footnote text-muted-foreground">{t('budget.pauseHint')}</small>
                    </span>
                    <Switch className="mt-0.5" checked={s.pause_at_cap} disabled={busy} aria-labelledby="ai-pause-label"
                      onCheckedChange={(v: boolean) => void save({ pause_at_cap: v }, t(v ? 'budget.pauseOn' : 'budget.pauseOff'))} />
                  </div>
                </>
              )}
            </div>
            {budget && <p className="px-4 text-footnote text-muted-foreground">{t('budget.tokensNote')}</p>}
          </section>

          <section className={cn(GROUP_SURFACE, 'px-4 py-3')} aria-labelledby="ai-usage-title">
            <h2 id="ai-usage-title" className="text-headline">{t('usage.title')}</h2>
            {!budget ? null : budget.by_mode.length === 0 ? (
              <p className="mt-2 text-subhead text-muted-foreground">{t('usage.empty')}</p>
            ) : (
              // The bar's legend as rows: name at the start, number at the end.
              <SplitBar parts={usageParts} className="mt-3 [&>ul]:flex-col [&_li>span:last-child]:ms-auto" />
            )}
          </section>
        </div>
      </div>

      <HoldingMessageEditor value={s.holding_message ?? null} defaultText={view.holding_message_default} busy={busy}
        onSave={(v) => save({ holding_message: v }, t('holding.saved'))} />

      {instagram && (
        <InstagramGoalsEditor initial={s.instagram_goals ?? NO_GOALS} busy={busy}
          onSave={(goals) => save({ instagram_goals: goals })} />
      )}
      <p className="px-4 text-footnote text-muted-foreground">
        {ts('staffReviewNote')} {ts('autonomousNote')}{' '}
        <button type="button" onClick={onOpenSetup} className={linkClass}>{t('features.setupLink')}</button>
      </p>
    </section>
  );
}

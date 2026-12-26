'use client';

// Settings → Plan & usage → Usage alerts (admins, v1.3-e): the plan-limit levels that warn, who is told, and one
// alert a month when Meta's estimated WhatsApp charges pass an amount. Renders nothing while
// USAGE_ALERT_SETTINGS_ENABLED is off (404), for anyone who may not see it (403) or when it cannot be read.

import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';

import { useGapNotes } from '@/components/analytics/insights/use-gap-notes';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { FigureGaps } from '@/lib/analytics/known-days';
import { authFetch } from '@/lib/auth/client';
import { formatMajor } from '@/lib/format/money';
import { useSettingsDraft } from '../settings-draft';
import { SettingsBlock, SettingsGroup } from '../settings-row';

const ENDPOINT = '/api/account/alert-settings/usage';

export interface UsageAlertsView {
  settings: { thresholds: number[]; recipients: string[] | null; spend_alert_amount: number | null; spend_alert_currency: string | null };
  limits: { max_thresholds: number; min_threshold: number };
  admins: { user_id: string; name: string; role: string }[];
  spend: { currency: string | null; month_to_date: number; synced_at: string | null; gaps?: FigureGaps };
}

/** What the form holds: the levels below 100 and the amount as typed. */
export interface UsageAlertsDraft { levels: string[]; chosen: boolean; people: string[]; amount: string }

export function usageAlertsDraft(view: UsageAlertsView): UsageAlertsDraft {
  // Someone who is no longer an owner or admin cannot be saved again; with nobody left the alerts go to everyone.
  const people = (view.settings.recipients ?? []).filter((id) => view.admins.some((a) => a.user_id === id));
  return {
    levels: view.settings.thresholds.filter((n) => n !== 100).map(String),
    chosen: people.length > 0,
    people,
    amount: view.settings.spend_alert_amount === null ? '' : String(view.settings.spend_alert_amount),
  };
}

/** The settings, or null when the switch is off, the member may not see them or they cannot be read. */
export async function loadUsageAlerts(signal?: AbortSignal): Promise<UsageAlertsView | null> {
  const response = await authFetch(ENDPOINT, { cache: 'no-store', signal });
  return response.ok ? ((await response.json()) as UsageAlertsView) : null;
}

export type UsageAlertsError = 'invalidThresholds' | 'invalidRecipients' | 'invalidAmount' | 'spendUnavailable' | 'failed';
const ERROR_KEYS: Record<string, UsageAlertsError> = {
  invalid_thresholds: 'invalidThresholds', invalid_recipients: 'invalidRecipients', invalid_amount: 'invalidAmount', no_cost_data: 'spendUnavailable',
};

/** Saves the form; answers the new view, or which message to show. */
export async function saveUsageAlerts(draft: UsageAlertsDraft): Promise<UsageAlertsView | UsageAlertsError> {
  const levels = draft.levels.map((level) => Number(level));
  if (levels.some((n) => !Number.isInteger(n) || n < 10 || n > 99) || new Set(levels).size !== levels.length) return 'invalidThresholds';
  const response = await authFetch(ENDPOINT, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      thresholds: [...levels, 100],
      recipients: draft.chosen ? draft.people : null,
      spend_alert_amount: draft.amount.trim() === '' ? null : Number(draft.amount),
    }),
  });
  const json = (await response.json().catch(() => ({}))) as UsageAlertsView & { code?: string };
  return response.ok ? json : ERROR_KEYS[json.code ?? ''] ?? 'failed';
}

/** What is not in this month's figure, in the words of the spend report. */
function GapNotes({ gaps }: { gaps: FigureGaps }) {
  return <>{useGapNotes()(gaps).map((note) => <span key={note} className="block">{note}</span>)}</>;
}

export function UsageAlertsForm({ view, draft, error, saving, onChange }: {
  view: UsageAlertsView;
  draft: UsageAlertsDraft;
  error: UsageAlertsError | null;
  saving: boolean;
  onChange: (next: Partial<UsageAlertsDraft>) => void;
}) {
  const t = useTranslations('UsageAlerts');
  const locale = useLocale();
  const currency = view.spend.currency;
  const problem = (...keys: UsageAlertsError[]) => (error && keys.includes(error)
    ? <p role="alert" className="mt-2 text-xs text-destructive">{t(error)}</p> : null);

  return (
    <SettingsGroup title={t('title')} testId="usage-alerts-card">
      <SettingsBlock>
        <p className="text-sm font-medium text-foreground">{t('thresholdsLabel')}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('thresholdsHint')}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {draft.levels.map((level, index) => (
            // Levels have no id of their own; the list is short and edited in place.
            <span key={index} className="inline-flex items-center gap-1">
              <Input
                type="number" inputMode="numeric" min={view.limits.min_threshold} max={99} step={1} value={level} disabled={saving}
                aria-label={t('thresholdsLabel')} className="h-11 w-20 sm:h-9"
                onChange={(e) => onChange({ levels: draft.levels.map((l, i) => (i === index ? e.target.value : l)) })}
              />
              <span aria-hidden className="text-sm text-muted-foreground">%</span>
              <Button
                variant="ghost" size="icon" className="size-11 sm:size-9" disabled={saving} aria-label={t('removeThreshold', { percent: level })}
                onClick={() => onChange({ levels: draft.levels.filter((_, i) => i !== index) })}
              >
                <X aria-hidden />
              </Button>
            </span>
          ))}
          <span className="inline-flex h-11 items-center rounded-md bg-muted px-3 text-sm text-muted-foreground sm:h-9">{t('always')}</span>
          {draft.levels.length < view.limits.max_thresholds - 1 && (
            <Button variant="outline" size="sm" className="min-h-11 sm:min-h-9" disabled={saving} onClick={() => onChange({ levels: [...draft.levels, ''] })}>
              <Plus aria-hidden />{t('addThreshold')}
            </Button>
          )}
        </div>
        {problem('invalidThresholds')}
      </SettingsBlock>

      <SettingsBlock>
        <p id="usage-alerts-people" className="text-sm font-medium text-foreground">{t('recipientsLabel')}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('recipientsHint')}</p>
        <RadioGroup
          className="mt-1 gap-0" aria-labelledby="usage-alerts-people" disabled={saving} value={draft.chosen ? 'chosen' : 'all'}
          onValueChange={(value) => onChange({ chosen: value === 'chosen' })}
        >
          {(['all', 'chosen'] as const).map((value) => (
            <label key={value} className="flex min-h-11 items-center gap-3 text-sm">
              <RadioGroupItem value={value} />{t(value === 'all' ? 'recipientsAll' : 'recipientsChosen')}
            </label>
          ))}
        </RadioGroup>
        {draft.chosen && (
          <div className="pl-7">
            {view.admins.map((admin) => (
              <label key={admin.user_id} className="flex min-h-11 items-center gap-3 text-sm">
                <Checkbox
                  checked={draft.people.includes(admin.user_id)} disabled={saving}
                  onCheckedChange={(on) => onChange({ people: on ? [...draft.people, admin.user_id] : draft.people.filter((id) => id !== admin.user_id) })}
                />
                <span className="min-w-0 truncate">{admin.name || admin.user_id.slice(0, 8)}</span>
              </label>
            ))}
          </div>
        )}
        {problem('invalidRecipients')}
      </SettingsBlock>

      <SettingsBlock>
        <label htmlFor="usage-alerts-spend" className="text-sm font-medium text-foreground">{t('spendLabel')}</label>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('spendHint')}</p>
        <div className="mt-3 flex items-center gap-2">
          <Input
            id="usage-alerts-spend" type="number" inputMode="decimal" min={0} step="any" className="h-11 w-40 sm:h-9"
            value={draft.amount} disabled={saving || !currency} onChange={(e) => onChange({ amount: e.target.value })}
          />
          {currency && <span className="text-sm text-muted-foreground">{currency}</span>}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {currency ? t('spendSoFar', { amount: formatMajor(Math.round(view.spend.month_to_date * 100) / 100, currency, { locale }) }) : t('spendUnavailable')}
          {view.spend.gaps && <GapNotes gaps={view.spend.gaps} />}
        </p>
        {problem('invalidAmount')}
      </SettingsBlock>

      {(error === 'failed' || error === 'spendUnavailable') && <SettingsBlock>{problem(error)}</SettingsBlock>}
    </SettingsGroup>
  );
}

export function UsageAlertsCard() {
  const t = useTranslations('UsageAlerts');
  const [view, setView] = useState<UsageAlertsView | null>(null);
  const [draft, setDraft] = useState<UsageAlertsDraft | null>(null);
  const [error, setError] = useState<UsageAlertsError | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    loadUsageAlerts(controller.signal).catch(() => null).then((next) => {
      if (controller.signal.aborted || !next) return;
      setView(next);
      setDraft(usageAlertsDraft(next));
    });
    return () => controller.abort();
  }, []);

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    const result = await saveUsageAlerts(draft).catch((): UsageAlertsError => 'failed');
    setSaving(false);
    if (typeof result === 'string') {
      setError(result);
      toast.error(t('failed'));
      return;
    }
    setError(null);
    setView(result);
    setDraft(usageAlertsDraft(result));
    toast.success(t('saved'));
  };
  const saved = view && usageAlertsDraft(view);
  useSettingsDraft('plan:alerts', {
    dirty: JSON.stringify(draft) !== JSON.stringify(saved),
    saving,
    save,
    discard: () => { setError(null); setDraft(saved); },
  });

  if (!view || !draft) return null;
  return <UsageAlertsForm view={view} draft={draft} error={error} saving={saving}
    onChange={(next) => { setError(null); setDraft({ ...draft, ...next }); }} />;
}

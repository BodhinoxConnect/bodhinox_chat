'use client';

// Ads → Rules: automated rules checked every hour against the stored results,
// e.g. "Pause any ad set whose cost per result is above 200 over the last 3
// days, once it has spent 500". Every member sees the rules and what they did;
// admins create, switch and delete them. Pausing needs ad management.

import { useCallback, useEffect, useState } from 'react';
import { Bell, Loader2, Pause, Trash2, Zap, type LucideIcon } from 'lucide-react';
import { AdsList, AdsRow, LoadingRows } from '@/components/ads/ads-ui';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { AppIcon } from '@/components/ai/kit/app-icon';
import type { TileTone } from '@/components/settings/settings-sections';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { authFetch } from '@/lib/auth/client';
import type { AdRuleActionDto, AdRuleDto } from '@/lib/meta-ads/rules';

const LEVELS = ['campaign', 'adset', 'ad'] as const;
const METRICS = ['cost_per_result', 'spend', 'ctr', 'cpm'] as const;
const WINDOWS = [1, 3, 7] as const;
/** A row's tile says what the rule does. */
const TILES: Record<AdRuleDto['action'], { icon: LucideIcon; tone: TileTone }> = {
  pause: { icon: Pause, tone: 'orange' },
  notify: { icon: Bell, tone: 'red' },
};

/** A typed amount: "12,50" is 12.50, as people write it in many countries. */
const typedNumber = (text: string) => Number(text.trim().replace(/^(\d+),(\d{1,2})$/, '$1.$2'));

async function post(body: Record<string, unknown>) {
  const res = await authFetch('/api/meta-ads/rules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error('failed'), { code: typeof payload.error === 'string' ? payload.error : undefined });
  return payload as { rule?: AdRuleDto };
}

export function RulesPanel({ canManage, canPause, adding, onAddingChange }: {
  canManage: boolean; canPause: boolean; adding: boolean; onAddingChange: (open: boolean) => void;
}) {
  const t = useTranslations('Ads.rules');
  const tAds = useTranslations('Ads');
  const confirm = useConfirm();
  const { formatWith } = useWorkspaceTime();
  const [data, setData] = useState<{ rules: AdRuleDto[]; actions: AdRuleActionDto[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/rules', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setData(await res.json());
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const sentence = (r: AdRuleDto) => t('sentence', {
    action: t(`actions.${r.action}`), level: t(`levels.${r.level}`), metric: t(`metrics.${r.metric}`), operator: t(`operators.${r.operator}`),
    threshold: r.metric === 'ctr' ? `${r.threshold}%` : String(r.threshold), days: r.windowDays,
  }) + (r.minSpend > 0 ? ` ${t('minSpendSentence', { amount: String(r.minSpend) })}` : '');

  const toggle = async (rule: AdRuleDto, enabled: boolean) => {
    setBusy(rule.id);
    try {
      const { rule: next } = await post({ action: 'enable', id: rule.id, enabled });
      if (next) setData((d) => d && { ...d, rules: d.rules.map((r) => (r.id === next.id ? next : r)) });
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(null);
    }
  };
  const remove = async (rule: AdRuleDto) => {
    if (!(await confirm({ title: t('deleteTitle', { name: rule.name }), body: t('deleteBody'), confirmLabel: t('deleteAction'), destructive: true }))) return;
    setBusy(rule.id);
    try {
      await post({ action: 'delete', id: rule.id });
      setData((d) => d && { ...d, rules: d.rules.filter((r) => r.id !== rule.id) });
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(null);
    }
  };

  const lastRun = data?.rules.reduce<string | null>((latest, r) =>
    r.lastRunAt && (!latest || new Date(r.lastRunAt) > new Date(latest)) ? r.lastRunAt : latest, null);
  const when = (at: string) => formatWith(at, { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <section data-support-area="ads.rules" aria-label={t('title')} className="space-y-3" data-testid="ads-rules">
      <p className="text-sm text-muted-foreground">{t('description')}</p>
      {data === null ? (
        failed ? <InlineError message={tAds('loadFailed')} onRetry={() => void load()} /> : <LoadingRows rows={3} />
      ) : data.rules.length === 0 ? (
        <div className="rounded-group border border-separator bg-grouped-surface">
          <EmptyState icon={Zap} title={t('emptyTitle')} body={t('emptyBody')}
            action={canManage ? <Button type="button" size="sm" variant="outline" onClick={() => onAddingChange(true)}>{t('new')}</Button> : undefined} />
        </div>
      ) : (
        <AdsList>
          {data.rules.map((r) => (
            <AdsRow
              key={r.id}
              leading={<AppIcon {...TILES[r.action]} className="size-10 rounded-[11px] [&_svg]:size-5" />}
              name={r.name}
              detail={sentence(r)}
              action={canManage ? (
                <Switch checked={r.enabled} disabled={busy === r.id || (r.action === 'pause' && !canPause && !r.enabled)}
                  aria-label={t('enabled', { name: r.name })} onCheckedChange={(next) => void toggle(r, next)} />
              ) : (
                <span className="text-xs text-muted-foreground">{r.enabled ? t('on') : t('off')}</span>
              )}
              actions={canManage ? [{
                label: t('deleteAction'), icon: <Trash2 className="size-4" aria-hidden />, destructive: true, disabled: busy === r.id, onSelect: () => void remove(r),
              }] : undefined}
              actionsLabel={tAds('actionsFor', { name: r.name })}
            />
          ))}
        </AdsList>
      )}
      {lastRun && <p className="text-xs text-muted-foreground">{t('lastChecked', { at: when(lastRun) })}</p>}
      {data && data.actions.length > 0 && (
        <AdsList title={t('recent')}>
          {data.actions.map((a) => (
            <AdsRow
              key={a.id}
              leading={<AppIcon {...TILES[a.action]} className="size-10 rounded-[11px] [&_svg]:size-5" />}
              name={a.objectName ?? a.objectId}
              detail={data.rules.find((r) => r.id === a.ruleId)?.name}
              value={(
                <>
                  {t(`outcomes.${a.outcome}`)}
                  {' · '}{when(a.createdAt)}
                </>
              )}
            />
          ))}
        </AdsList>
      )}
      <p className="text-xs text-muted-foreground">{t('help')}</p>
      {adding && canManage && (
        <NewRuleDialog canPause={canPause} onClose={() => onAddingChange(false)}
          onCreated={(rule) => { setData((d) => d && { ...d, rules: [rule, ...d.rules] }); onAddingChange(false); }} />
      )}
    </section>
  );
}

function NewRuleDialog({ canPause, onClose, onCreated }: { canPause: boolean; onClose: () => void; onCreated: (rule: AdRuleDto) => void }) {
  const t = useTranslations('Ads.rules');
  const [name, setName] = useState('');
  const [ruleAction, setRuleAction] = useState<'pause' | 'notify'>(canPause ? 'pause' : 'notify');
  const [level, setLevel] = useState<(typeof LEVELS)[number]>('adset');
  const [metric, setMetric] = useState<(typeof METRICS)[number]>('cost_per_result');
  const [operator, setOperator] = useState<'gt' | 'lt'>('gt');
  const [threshold, setThreshold] = useState('');
  const [windowDays, setWindowDays] = useState<number>(3);
  const [minSpend, setMinSpend] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = typedNumber(threshold);
  const min = minSpend.trim() ? typedNumber(minSpend) : 0;
  const valid = name.trim().length > 0 && threshold.trim() !== '' && Number.isFinite(value) && value >= 0 && Number.isFinite(min) && min >= 0
    && (metric !== 'ctr' || value <= 100);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { rule } = await post({ action: 'create', name: name.trim(), ruleAction, level, metric, operator, threshold: value, windowDays, minSpend: min });
      toast.success(t('created'));
      onCreated(rule!);
    } catch (e) {
      const code = (e as { code?: string }).code;
      setError(code === 'limit_reached' ? t('limitReached') : code === 'manage_not_enabled' ? t('pauseNeedsManage') : t('failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <SheetContent size="md" className="w-full overflow-y-auto" data-testid="new-rule-dialog">
        <SheetHeader>
          <SheetTitle>{t('newTitle')}</SheetTitle>
          <SheetDescription>{t('newDescription')}</SheetDescription>
        </SheetHeader>
        <div className="grid gap-3 px-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="rule-name">{t('name')}</Label>
            <Input id="rule-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder={t('namePlaceholder')} />
          </div>
          <div className="space-y-1">
            <Label>{t('then')}</Label>
            <SegmentedControl aria-label={t('then')} value={ruleAction} onValueChange={setRuleAction}
              options={[{ value: 'pause', label: t('actions.pause'), disabled: !canPause }, { value: 'notify', label: t('actions.notify') }]} />
          </div>
          <div className="space-y-1">
            <Label>{t('anyActive')}</Label>
            <SegmentedControl aria-label={t('anyActive')} value={level} onValueChange={setLevel}
              options={LEVELS.map((l) => ({ value: l, label: t(`levels.${l}`) }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="rule-metric">{t('when')}</Label>
            <OptionSelect id="rule-metric" value={metric} onValueChange={(v) => setMetric(v as typeof metric)}
              options={METRICS.map((m) => ({ value: m, label: t(`metrics.${m}`) }))} />
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <div className="space-y-1">
              <Label>{t('is')}</Label>
              <SegmentedControl aria-label={t('is')} value={operator} onValueChange={setOperator}
                options={(['gt', 'lt'] as const).map((o) => ({ value: o, label: t(`operators.${o}`) }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rule-threshold">{metric === 'ctr' ? t('percent') : t('amount')}</Label>
              <Input id="rule-threshold" inputMode="decimal" value={threshold} onChange={(e) => setThreshold(e.target.value)} placeholder={metric === 'ctr' ? '0.8' : '200'} />
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t('over')}</Label>
            <SegmentedControl aria-label={t('over')} value={String(windowDays)} onValueChange={(v) => setWindowDays(Number(v))}
              options={WINDOWS.map((w) => ({ value: String(w), label: t('days', { days: w }) }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="rule-min">{t('minSpend')}</Label>
            <Input id="rule-min" inputMode="decimal" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="0" />
          </div>
        </div>
        <p className="px-4 text-xs text-muted-foreground">{t('currencyHelp')}</p>
        {error && <p className="px-4 text-sm text-destructive" role="alert">{error}</p>}
        <SheetFooter className="flex-row justify-end">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button type="button" onClick={() => void submit()} disabled={!valid || busy}>{busy && <Loader2 className="size-4 animate-spin" />} {t('create')}</Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

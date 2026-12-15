'use client';

// Settings → Billing → Add-ons (admins): buy AI credit packs (several sizes, valid 90 days), seats, WhatsApp
// numbers, Instagram accounts, practitioners or storage on top of the plan, and
// see or cancel the ones bought. Everything but AI credit packs renews with the plan
// until cancelled ("Renews on"); a cancelled one stays until its period ends
// ("Ends on"). Dates are in the workspace's time zone.
// Renders nothing for members who cannot manage billing. The server decides
// every price (for the workspace's billing interval), limit and status; a
// purchase whose outcome the provider did not confirm stays "pending" until it
// is reconciled.

import { useCallback, useEffect, useState } from 'react';
import { AtSign, HardDrive, Loader2, PackagePlus, Phone, Sparkles, Stethoscope, UserPlus, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { useFormatter, useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import type { AddonKind } from '@/lib/billing/entitlements-catalogue';
import type { BillingInterval } from '@/lib/billing/provider';
import { InlineError } from '@/components/ui/inline-error';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsIcon } from '../settings-row';
import { addonTerm, cancelMode, packId, priceKey } from './add-ons-model';
import { splitBytes } from './usage-meters';

const ICONS: Record<AddonKind, LucideIcon> = {
  ai_messages: Sparkles, extra_seats: UserPlus, extra_numbers: Phone, extra_instagram_accounts: AtSign, extra_staff: Stethoscope, extra_storage: HardDrive,
};

/** amountMinor: one pack for the workspace's billing period (AI credits: one-time, valid validDays), excl. GST. */
export interface AddonPackView { kind: AddonKind; quantity: number; amountMinor: number; currency: string; recurring: boolean; validDays?: number | null }
export interface AddonRowView {
  id: string;
  kind: AddonKind;
  quantity: number;
  status: 'pending' | 'active' | 'cancelled' | 'failed';
  amountMinor: number | null;
  currency: string | null;
  startsAt: string;
  endsAt: string | null;
  renews: boolean;
  createdAt: string;
  /** An AI credit pack's unspent credits. */
  creditsLeft?: number | null;
}
interface AddonsResponse { configured: boolean; interval: BillingInterval; packs: AddonPackView[]; addOns: AddonRowView[] }

const MAX_PACKS = 100;
const STATUS_VARIANT = { active: 'default', pending: 'secondary', cancelled: 'outline', failed: 'destructive' } as const;

/** `onChanged` runs after a purchase or cancellation (e.g. to reload plan limits). */
export function AddOnsCard({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('Settings.addOns');
  const confirm = useConfirm();
  const format = useFormatter();
  const { formatWith } = useWorkspaceTime();
  const [data, setData] = useState<AddonsResponse | null | 'hidden' | 'failed'>(null);
  const [packs, setPacks] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/billing/add-ons', { cache: 'no-store' });
      if (res.status === 403) return setData('hidden');
      if (!res.ok) return setData('failed');
      setData((await res.json()) as AddonsResponse);
    } catch {
      setData('failed');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (data === 'hidden') return null;
  const money = (minor: number, currency: string) => format.number(minor / 100, { style: 'currency', currency });
  // Storage packs are counted in bytes and shown in GB/TB.
  const kindLabel = (kind: AddonKind, quantity: number) => {
    if (kind !== 'extra_storage') return t(`kinds.${kind}`, { count: quantity });
    const { value, unit } = splitBytes(quantity);
    return t('kinds.extra_storage', { size: `${format.number(value)} ${unit}` });
  };
  const date = (iso: string) => formatWith(iso, { dateStyle: 'medium' });

  const buy = async (pack: AddonPackView) => {
    const id = packId(pack);
    const count = packs[id] ?? 1;
    setBusy(id);
    try {
      const res = await authFetch('/api/billing/add-ons', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: pack.kind, quantity: pack.quantity, packs: count }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 201) toast.success(t('purchased'));
      else if (res.status === 202) toast.info(t('purchasePending'));
      else toast.error(body.error || t('purchaseFailed'));
      await load();
      onChanged?.();
    } catch {
      toast.error(t('purchaseFailed'));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async (row: AddonRowView) => {
    const atPeriodEnd = cancelMode(row) === 'period_end';
    const ok = atPeriodEnd
      ? await confirm({ title: t('cancelRenewalConfirm', { date: date(row.endsAt!) }), confirmLabel: t('cancelRenewal'), destructive: true })
      : await confirm({ title: t('cancelConfirm'), confirmLabel: t('cancel'), destructive: true });
    if (!ok) return;
    setBusy(row.id);
    try {
      const res = await authFetch(`/api/billing/add-ons?id=${encodeURIComponent(row.id)}`, { method: 'DELETE' });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) toast.success(t(atPeriodEnd ? 'renewalCancelled' : 'cancelled'));
      else toast.error(body.error || t('cancelFailed'));
      await load();
      onChanged?.();
    } catch {
      toast.error(t('cancelFailed'));
    } finally {
      setBusy(null);
    }
  };

  const row = cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center gap-3 px-4 py-3 @2xl:px-6');
  const ready = data !== null && data !== 'failed';

  // Nothing to buy and nothing bought: no card.
  if (ready && !data.configured && data.addOns.length === 0) return null;

  return (
    <SettingsGroup
      testId="add-ons-card"
      icon={PackagePlus}
      title={t('title')}
      footer={t('description')}
    >
      {data === null ? (
        <div className={cn(row, 'flex-nowrap')} role="status" aria-busy="true">
          <div className="h-4 flex-1 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          <div className="h-8 w-28 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
        </div>
      ) : data === 'failed' ? (
        <InlineError message={t('loadFailed')} onRetry={() => { setData(null); void load(); }} />
      ) : (
        <>
          {!data.configured ? (
            <div className={row}><p className="text-sm text-muted-foreground">{t('notConfigured')}</p></div>
          ) : (
            data.packs.map((pack) => {
              const id = packId(pack);
              return (
              <div key={id} className={row}>
                <SettingsIcon icon={ICONS[pack.kind]} tone="neutral" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">{kindLabel(pack.kind, pack.quantity)}</p>
                  <p className="text-xs text-muted-foreground">
                    {t(priceKey(pack, data.interval), { price: money(pack.amountMinor, pack.currency) })}
                    {pack.validDays ? <> · {t('validDays', { days: pack.validDays })}</> : null}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  {t('packs')}
                  <Input type="number" min={1} max={MAX_PACKS} className="h-11 w-20 sm:h-8" value={packs[id] ?? 1}
                    onChange={(e) => setPacks((p) => ({ ...p, [id]: Math.min(MAX_PACKS, Math.max(1, Math.floor(Number(e.target.value) || 1))) }))} />
                </label>
                <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy !== null} onClick={() => void buy(pack)}>
                  {busy === id && <Loader2 className="mr-1 size-3.5 animate-spin" />}
                  {t('buy', { price: money(pack.amountMinor * (packs[id] ?? 1), pack.currency) })}
                </Button>
              </div>
              );
            })
          )}
          {data.configured && <div className={row}><p className="text-xs text-muted-foreground">{t('coverage')}</p></div>}
          {data.addOns.length === 0 ? (
            <div className={row}><p className="text-sm text-muted-foreground">{t('empty')}</p></div>
          ) : (
            <div data-testid="add-ons-list" className={SETTINGS_ROW_HAIRLINE}>
              {data.addOns.map((addOn) => {
                const term = addonTerm(addOn);
                const mode = cancelMode(addOn);
                return (
                <div key={addOn.id} className={cn(row, 'text-sm')}>
                  <span className="min-w-0 flex-1 text-foreground">{kindLabel(addOn.kind, addOn.quantity)}</span>
                  <Badge variant={STATUS_VARIANT[addOn.status]}>{t(`status.${addOn.status}`)}</Badge>
                  <span className="text-xs text-muted-foreground">
                    {term ? t(term.term, { date: date(term.date) }) : date(addOn.createdAt)}
                  </span>
                  {term && typeof addOn.creditsLeft === 'number' && (
                    <span className="text-xs text-muted-foreground">{t('creditsLeft', { count: addOn.creditsLeft })}</span>
                  )}
                  {mode && (
                    <Button variant="ghost" size="sm" className="min-h-11 text-destructive sm:min-h-8" disabled={busy !== null} onClick={() => void cancel(addOn)}>
                      {t(mode === 'period_end' ? 'cancelRenewal' : 'cancel')}
                    </Button>
                  )}
                  {addOn.status === 'pending' && <p className="basis-full text-xs text-muted-foreground">{t('pendingHint')}</p>}
                </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  );
}

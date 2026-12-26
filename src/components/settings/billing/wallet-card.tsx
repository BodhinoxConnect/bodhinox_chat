'use client';

// Settings → Plan & usage → Calling balance (ca3-a), for owners and admins with billing access: the prepaid money for AI phone calls, adding
// money, the limits per day and month, and the history. Renders nothing on 404 (calls are not charged and no money is left) or 403.
// The server decides every amount. The payment window's success changes nothing: the money is there when Razorpay's webhook has confirmed it,
// so after a payment this asks for the balance every 3 seconds, as the plan page does for a plan.

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { formatCallDuration } from '@/components/calls/call-history/format';
import { fetchWallet, WalletWarning } from '@/components/voice/wallet-warning';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatMoney } from '@/lib/format/money';
import type { WalletCaps, WalletEntriesPage, WalletEntry, WalletView } from '@/lib/voice/wallet/view';
import { useSettingsDraft } from '../settings-draft';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';
import { openCheckout, type OrderSession } from './razorpay-checkout';

const POLL_MS = 3_000;
const POLL_LIMIT = 20;
const LINK = 'inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline sm:min-h-0';

const money = (paise: number) => formatMoney(paise, 'INR');

/** Whole rupees as typed, or null. */
export function wholeRupees(text: string, min: number, max: number): number | null {
  const typed = text.trim();
  const rupees = /^\d{1,9}$/.test(typed) ? Number(typed) : NaN;
  return rupees >= min && rupees <= max ? rupees : null;
}

/** What is paid for an amount, in paise. 18% of whole rupees is a whole number of paise, so this is the server's own amount. */
export function payable(rupees: number, gstBps: number): { credit: number; gst: number; total: number } {
  const credit = rupees * 100, gst = (rupees * gstBps) / 100;
  return { credit, gst, total: credit + gst };
}

const START_ERRORS = ['profile_required', 'outside_india', 'workspace_suspended', 'not_configured', 'too_many', 'window', 'failed'] as const;
type StartError = (typeof START_ERRORS)[number];

function AddMoney({ topup, onPaid }: { topup: NonNullable<WalletView['topup']>; onPaid: () => void }) {
  const t = useTranslations('Voice.wallet.add');
  const tWallet = useTranslations('Voice.wallet');
  const tBilling = useTranslations('Billing.checkout');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<StartError | null>(null);
  const rupees = wholeRupees(text, topup.min_rupees, topup.max_rupees);
  const sum = rupees === null ? null : payable(rupees, topup.gst_bps);

  const pay = async () => {
    if (rupees === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await authFetch('/api/voice/wallet/topups', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rupees }),
      });
      const body = await response.json().catch(() => ({})) as OrderSession & { code?: string };
      if (!response.ok) return setError(response.status === 429 ? 'too_many' : START_ERRORS.find((code) => code === body.code) ?? 'failed');
      const outcome = await openCheckout(body, { name: tBilling('name'), description: tWallet('title') }).catch(() => null);
      if (outcome === null) return setError('window');
      if (outcome !== 'authorised') return;
      setText('');
      onPaid();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsBlock>
      <form data-wallet-add className="space-y-3" onSubmit={(e) => { e.preventDefault(); void pay(); }}>
        <div>
          <label htmlFor="wallet-amount" className="text-sm font-medium text-foreground">{t('amount')}</label>
          <p id="wallet-amount-hint" className="mt-0.5 text-xs text-muted-foreground">
            {t('hint', { min: formatMoney(topup.min_rupees * 100, 'INR'), max: formatMoney(topup.max_rupees * 100, 'INR') })}
          </p>
          <Input id="wallet-amount" inputMode="numeric" autoComplete="off" maxLength={9} className="mt-2 h-11 w-40 sm:h-9" value={text} disabled={busy}
            aria-describedby="wallet-amount-hint" aria-invalid={text !== '' && rupees === null ? true : undefined}
            onChange={(e) => { setText(e.target.value); setError(null); }} />
        </div>
        {sum && (
          <dl data-wallet-sum className="grid max-w-xs grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t('credit')}</dt><dd className="text-end tabular-nums">{money(sum.credit)}</dd>
            <dt className="text-muted-foreground">{t('gst', { percent: topup.gst_bps / 100 })}</dt><dd className="text-end tabular-nums">{money(sum.gst)}</dd>
            <dt className="font-medium">{t('total')}</dt><dd className="text-end font-medium tabular-nums">{money(sum.total)}</dd>
          </dl>
        )}
        {error && (
          <p role="alert" data-wallet-error={error} className="text-xs text-destructive">
            {t(`errors.${error}`)}{error === 'profile_required' && <> <Link href="/settings?tab=billing-details" className="font-medium underline">{t('details')}</Link></>}
          </p>
        )}
        <Button type="submit" className="min-h-11 sm:min-h-9" disabled={busy || rupees === null}>
          {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}
          {sum ? t('pay', { amount: money(sum.total) }) : t('title')}
        </Button>
      </form>
    </SettingsBlock>
  );
}

function Limits({ wallet, onSaved }: { wallet: WalletView; onSaved: (next: WalletView) => void }) {
  const t = useTranslations('Voice.wallet.limits');
  const saved = { day: wallet.daily_cap_rupees?.toString() ?? '', month: wallet.monthly_cap_rupees?.toString() ?? '' };
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState(false);
  const read = (text: string) => (text.trim() === '' ? null : wholeRupees(text, 1, 10_000_000) ?? undefined);

  const save = async () => {
    const daily_cap_rupees = read(draft.day), monthly_cap_rupees = read(draft.month);
    setChecked(true);
    if (daily_cap_rupees === undefined || monthly_cap_rupees === undefined) return;
    setSaving(true);
    try {
      const body: WalletCaps = { daily_cap_rupees, monthly_cap_rupees };
      const response = await authFetch('/api/voice/wallet', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(String(response.status));
      onSaved((await response.json()) as WalletView);
      setDraft({ day: daily_cap_rupees?.toString() ?? '', month: monthly_cap_rupees?.toString() ?? '' });
      setChecked(false);
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  };
  useSettingsDraft('plan:calls', {
    dirty: draft.day !== saved.day || draft.month !== saved.month, saving, save, discard: () => { setChecked(false); setDraft(saved); },
  });

  return (
    <>
      {(['day', 'month'] as const).map((key) => {
        const wrong = checked && read(draft[key]) === undefined;
        return (
          <SettingsRow key={key} label={t(key)} hint={t('hint')} htmlFor={`wallet-limit-${key}`} error={wrong ? t('invalid') : null} errorId={`wallet-limit-${key}-error`}>
            <Input id={`wallet-limit-${key}`} inputMode="numeric" autoComplete="off" maxLength={8} className="h-11 sm:h-9" value={draft[key]} disabled={saving}
              aria-invalid={wrong || undefined} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
          </SettingsRow>
        );
      })}
      <SettingsBlock className="py-2"><Link href="/settings?tab=voice" className={LINK}>{t('longest')}</Link></SettingsBlock>
    </>
  );
}

function History({ version }: { version: string }) {
  const t = useTranslations('Voice.wallet.history');
  const tLine = useTranslations('Calls.line');
  const { formatWith } = useWorkspaceTime();
  const [entries, setEntries] = useState<WalletEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  const asked = useRef(0);

  const load = useCallback(async (before: string | null) => {
    const turn = ++asked.current;
    setState('busy');
    try {
      const response = await authFetch(`/api/voice/wallet/entries${before ? `?before=${before}` : ''}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(String(response.status));
      const page = (await response.json()) as WalletEntriesPage;
      if (turn !== asked.current) return;
      setEntries((old) => (before && old ? [...old, ...page.entries] : page.entries));
      setNext(page.next);
      setState('idle');
    } catch {
      if (turn === asked.current) setState('failed');
    }
  }, []);
  // Money that moved is shown at once, from the newest entry again.
  useEffect(() => {
    const turns = asked;
    void load(null);
    return () => { turns.current++; };
  }, [load, version]);

  return (
    <SettingsBlock>
      <h4 className="text-sm font-medium text-foreground">{t('title')}</h4>
      {state === 'failed' ? <InlineError className="py-4" message={t('failed')} onRetry={() => void load(entries ? next : null)} />
        : entries === null ? <div aria-hidden className="mt-3 h-12 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          : entries.length === 0 && <p data-wallet-no-entries className="mt-2 text-sm text-muted-foreground">{t('empty')}</p>}
      {!!entries?.length && (
        <ul className="mt-2 divide-y divide-separator">
          {entries.map((entry) => (
            <li key={entry.id} data-wallet-entry={entry.kind} className="flex min-h-11 items-center justify-between gap-4 py-2 text-sm">
              <span className="min-w-0">
                {entry.call_id ? <Link href={`/inbox/calls/ai/${entry.call_id}`} className="font-medium text-primary hover:underline">{t(`kinds.${entry.kind}`)}</Link>
                  : <span className="font-medium">{t(`kinds.${entry.kind}`)}</span>}
                <span className="block text-xs text-muted-foreground">
                  {formatWith(entry.at, { dateStyle: 'medium', timeStyle: 'short' })}{entry.seconds !== null && ` · ${formatCallDuration(entry.seconds, tLine)}`}
                </span>
              </span>
              <bdi className="shrink-0 tabular-nums">{entry.amount_paise > 0 ? '+' : ''}{money(entry.amount_paise)}</bdi>
            </li>
          ))}
        </ul>
      )}
      {next && state !== 'failed' && (
        <Button variant="outline" size="sm" className="mt-2 min-h-11 sm:min-h-8" disabled={state === 'busy'} onClick={() => void load(next)}>{t('more')}</Button>
      )}
    </SettingsBlock>
  );
}

export function WalletCard() {
  const t = useTranslations('Voice.wallet');
  const [wallet, setWallet] = useState<WalletView | 'hidden' | 'failed' | null>(null);
  const [paid, setPaid] = useState<'confirming' | 'later' | null>(null);
  const live = useRef(true);

  const load = () => fetchWallet().then((result) => { if (live.current) setWallet(result); });
  useEffect(() => {
    live.current = true;
    void fetchWallet().then((result) => { if (live.current) setWallet(result); });
    return () => { live.current = false; };
  }, []);

  /** The money is there once the newest top-up is another one than before the payment. */
  const awaitMoney = async (before: string | null) => {
    setPaid('confirming');
    for (let i = 0; i < POLL_LIMIT && live.current; i++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const now = await fetchWallet();
      if (!live.current) return;
      if (typeof now === 'string' || now.last_topup === before) continue;
      setWallet(now);
      setPaid(null);
      toast.success(t('add.added'));
      return;
    }
    if (live.current) setPaid('later');
  };

  if (wallet === null || wallet === 'hidden') return null;
  if (wallet === 'failed') return <SettingsGroup testId="wallet-card" title={t('title')}><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsGroup>;
  return (
    <SettingsGroup testId="wallet-card" title={t('title')} footer={t('about')}>
      {(wallet.level === 'low' || wallet.level === 'empty') && <SettingsBlock><WalletWarning level={wallet.level} /></SettingsBlock>}
      <SettingsBlock>
        <p className="text-sm text-muted-foreground">{t('free')}</p>
        <p data-wallet-free className="text-2xl font-semibold tabular-nums">{money(wallet.free_paise)}</p>
        {wallet.minutes !== null && <p data-wallet-minutes className="text-sm">{t('minutes', { count: wallet.minutes })}</p>}
        {wallet.held_paise > 0 && <p data-wallet-held className="text-sm text-muted-foreground">{t('held', { amount: money(wallet.held_paise) })}</p>}
        <p data-wallet-price className="mt-1 text-sm text-muted-foreground">
          {wallet.paise_per_minute === null ? t('off') : t('price', { price: money(wallet.paise_per_minute) })}
        </p>
      </SettingsBlock>
      {/* Kept in the page while it is empty, so that a screen reader hears the message when it comes. */}
      <div role="status" data-wallet-paid={paid ?? undefined}>
        {paid && (
          <SettingsBlock className="flex items-center gap-2 text-sm">
            {paid === 'confirming' && <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />}{t(`add.${paid}`)}
          </SettingsBlock>
        )}
      </div>
      {wallet.topup && paid !== 'confirming' && <AddMoney topup={wallet.topup} onPaid={() => void awaitMoney(wallet.last_topup)} />}
      {wallet.on && <Limits wallet={wallet} onSaved={setWallet} />}
      <History version={`${wallet.balance_paise}:${wallet.last_topup}`} />
    </SettingsGroup>
  );
}

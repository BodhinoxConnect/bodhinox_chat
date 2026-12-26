'use client';

// Settings → Plan & usage → Calling balance (ca3-a), for owners and admins with billing access: the prepaid money for AI phone calls, adding
// money, the limits per day and month, and the history. Renders nothing on 404 (calls are not charged and no money is left) or 403, and
// nothing when the first look fails: this screen cannot know then whether the workspace has a balance at all.
// The server decides every amount. The payment window's success changes nothing: the money is there when Razorpay's webhook has confirmed it,
// so after a payment this asks for the balance every 3 seconds, as the plan page does for a plan, and after that each time the member comes back.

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
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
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

/** Whole rupees as typed, also with commas between the thousands (1,00,000 or 100,000), or null. */
export function wholeRupees(text: string, min: number, max: number): number | null {
  const typed = /^\d{1,3}(,\d{2,3})*,\d{3}$/.test(text.trim()) ? text.replaceAll(',', '').trim() : text.trim();
  const rupees = /^\d{1,9}$/.test(typed) ? Number(typed) : NaN;
  return rupees >= min && rupees <= max ? rupees : null;
}

/** What is paid for an amount, in paise. 18% of whole rupees is a whole number of paise, so this is the server's own amount. */
export function payable(rupees: number, gstBps: number): { credit: number; gst: number; total: number } {
  const credit = rupees * 100, gst = (rupees * gstBps) / 100;
  return { credit, gst, total: credit + gst };
}

const START_ERRORS = ['profile_required', 'outside_india', 'workspace_suspended', 'workspace_closing', 'demo_workspace', 'not_configured', 'too_many', 'window', 'failed'] as const;
type StartError = (typeof START_ERRORS)[number];

/** `onOpening` runs just before the payment window opens; false stops it. Then onPaid or onClosed: it ended otherwise, which does not prove that nothing was paid. */
export function AddMoney({ topup, onOpening, onClosed, onPaid }: {
  topup: NonNullable<WalletView['topup']>; onOpening: () => Promise<boolean>; onClosed: () => void; onPaid: () => void;
}) {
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
      if (!(await onOpening())) return setError('failed');
      const outcome = await openCheckout(body, { name: tBilling('name'), description: tWallet('title') }).catch(() => null);
      if (outcome !== 'authorised') onClosed();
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
          <Input id="wallet-amount" inputMode="numeric" autoComplete="off" maxLength={12} className="mt-2 h-11 w-40 sm:h-9" value={text} disabled={busy}
            aria-describedby="wallet-amount-hint" aria-invalid={text !== '' && rupees === null ? true : undefined}
            onChange={(e) => { setText(e.target.value); setError(null); }} />
        </div>
        {/* Kept in the page while it is empty, so that a screen reader hears the sum when it comes. */}
        <div aria-live="polite" aria-atomic="true">
          {sum && (
            <dl data-wallet-sum className="grid max-w-xs grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
              <dt className="text-muted-foreground">{t('credit')}</dt><dd className="text-end tabular-nums">{money(sum.credit)}</dd>
              <dt className="text-muted-foreground">{t('gst', { percent: topup.gst_bps / 100 })}</dt><dd className="text-end tabular-nums">{money(sum.gst)}</dd>
              <dt className="font-medium">{t('total')}</dt><dd className="text-end font-medium tabular-nums">{money(sum.total)}</dd>
            </dl>
          )}
        </div>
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

const LIMITS = ['day', 'month'] as const;
const LIMIT_FIELD = { day: 'daily_cap_rupees', month: 'monthly_cap_rupees' } as const;

export function Limits({ wallet, onSaved }: { wallet: WalletView; onSaved: (next: WalletView) => void }) {
  const t = useTranslations('Voice.wallet.limits');
  const maySetCalls = useCan('edit-settings', 'calls');
  const saved = { day: wallet.daily_cap_rupees?.toString() ?? '', month: wallet.monthly_cap_rupees?.toString() ?? '' };
  /** Only what was typed: a limit that was not touched follows the server and is not sent. */
  const [draft, setDraft] = useState<{ day?: string; month?: string }>({});
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState(false);
  const read = (text: string) => (text.trim() === '' ? null : wholeRupees(text, 1, 10_000_000) ?? undefined);

  const text = { ...saved, ...draft };
  const changed = LIMITS.filter((key) => text[key] !== saved[key]);

  const save = async () => {
    setChecked(true);
    const body: WalletCaps = {};
    for (const key of changed) {
      const rupees = read(text[key]);
      if (rupees === undefined) return;
      body[LIMIT_FIELD[key]] = rupees;
    }
    setSaving(true);
    try {
      const response = await authFetch('/api/voice/wallet', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(String(response.status));
      onSaved((await response.json()) as WalletView);
      setDraft({});
      setChecked(false);
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  };
  useSettingsDraft('plan:calls', {
    dirty: changed.length > 0, saving, save, discard: () => { setChecked(false); setDraft({}); },
  });

  return (
    <>
      {LIMITS.map((key) => {
        const wrong = checked && read(text[key]) === undefined;
        return (
          <SettingsRow key={key} label={t(key)} hint={t('hint')} htmlFor={`wallet-limit-${key}`} error={wrong ? t('invalid') : null} errorId={`wallet-limit-${key}-error`}>
            <Input id={`wallet-limit-${key}`} inputMode="numeric" autoComplete="off" maxLength={12} className="h-11 sm:h-9" value={text[key]} disabled={saving}
              aria-invalid={wrong || undefined} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
          </SettingsRow>
        );
      })}
      {wallet.number_rent && <SettingsBlock className="py-2"><p className="text-sm text-muted-foreground">{t('rent')}</p></SettingsBlock>}
      {maySetCalls && <SettingsBlock className="py-2"><Link href="/settings?tab=voice" className={LINK}>{t('longest')}</Link></SettingsBlock>}
    </>
  );
}

export function History({ version }: { version: string }) {
  const t = useTranslations('Voice.wallet.history');
  const tLine = useTranslations('Calls.line');
  const { formatWith } = useWorkspaceTime();
  const { isOpen } = useAreaAccess();
  const [entries, setEntries] = useState<WalletEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  const asked = useRef(0);
  /** The page asked for last, for "Try again". */
  const page = useRef<string | null>(null);

  const load = useCallback(async (before: string | null) => {
    const turn = ++asked.current;
    page.current = before;
    setState('busy');
    try {
      const response = await authFetch(`/api/voice/wallet/entries${before ? `?before=${before}` : ''}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(String(response.status));
      const got = (await response.json()) as WalletEntriesPage;
      if (turn !== asked.current) return;
      setEntries((old) => (before && old ? [...old, ...got.entries] : got.entries));
      setNext(got.next);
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
      {state === 'failed' ? <InlineError className="py-4" message={t('failed')} onRetry={() => void load(page.current)} />
        : entries === null ? <div aria-hidden className="mt-3 h-12 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          : entries.length === 0 && <p data-wallet-no-entries className="mt-2 text-sm text-muted-foreground">{t('empty')}</p>}
      {!!entries?.length && (
        <ul className="mt-2 divide-y divide-separator">
          {entries.map((entry) => (
            <li key={entry.id} data-wallet-entry={entry.kind} className="flex min-h-11 items-center justify-between gap-4 py-2 text-sm">
              <span className="min-w-0">
                {entry.call_id && isOpen('/inbox/calls') ? <Link href={`/inbox/calls/ai/${entry.call_id}`} className="font-medium text-primary hover:underline">{t(`kinds.${entry.kind}`)}</Link>
                  : <span className="font-medium">{t(`kinds.${entry.kind}`)}</span>}
                <span className="block text-xs text-muted-foreground">
                  {formatWith(entry.at, { dateStyle: 'medium', timeStyle: 'short' })}{entry.seconds !== null && ` · ${formatCallDuration(entry.seconds, tLine)}`}
                  {entry.last4 && <> · <bdi>{entry.last4}</bdi></>}{entry.month && ` · ${formatWith(`${entry.month}T12:00:00Z`, { month: 'long', year: 'numeric' })}`}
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
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [paid, setPaid] = useState<'confirming' | 'later' | null>(null);
  const live = useRef(true);
  const status = useRef<HTMLDivElement>(null);
  /** The newest top-up this screen has shown; undefined before the first answer. */
  const known = useRef<string | null | undefined>(undefined);
  /** A payment may still arrive, or the first look failed: look again when the member comes back. */
  const awaited = useRef(false);
  /** The payment window is open: a look now could take its money for that of an earlier payment, and the wait after it would never end. */
  const windowOpen = useRef(false);

  /** Every answer comes through here. The money is there once the newest top-up is another one than the one shown before. */
  const show = useCallback((next: WalletView) => {
    // An older answer that came late: top-ups only get higher numbers.
    if (Number(next.last_topup) < Number(known.current)) return;
    const first = known.current === undefined, arrived = !first && next.last_topup !== known.current;
    known.current = next.last_topup;
    setWallet(next);
    if (awaited.current && arrived) {
      setPaid(null);
      toast.success(t('add.added'));
    }
    if (first || arrived) awaited.current = false;
  }, [t]);

  /** False when there was no answer to show. */
  const look = useCallback(() => fetchWallet().then((now) => {
    if (!live.current) return false;
    if (typeof now !== 'string') show(now);
    else if (known.current === undefined) awaited.current = now === 'failed';
    return typeof now !== 'string';
  }), [show]);

  useEffect(() => {
    live.current = true;
    void look();
    const back = () => { if (awaited.current && !windowOpen.current && document.visibilityState === 'visible') void look(); };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => {
      live.current = false;
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
    };
  }, [look]);

  const opening = async () => (windowOpen.current = await look());
  const closed = () => {
    windowOpen.current = false;
    awaited.current = true;
    // What arrived while the window was open.
    void look();
  };
  const awaitMoney = async () => {
    windowOpen.current = false;
    awaited.current = true;
    setPaid('confirming');
    // The form with the focus goes away now.
    status.current?.focus();
    for (let i = 0; i < POLL_LIMIT; i++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (live.current && awaited.current) await look();
      if (!live.current || !awaited.current) return;
    }
    setPaid('later');
  };

  if (wallet === null) return null;
  return (
    <SettingsGroup testId="wallet-card" title={t('title')} footer={t('about')}>
      {(wallet.level === 'low' || wallet.level === 'empty' || wallet.limit) && <SettingsBlock className="space-y-2"><WalletWarning wallet={wallet} /></SettingsBlock>}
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
      <div ref={status} role="status" tabIndex={-1} className="outline-none" data-wallet-paid={paid ?? undefined}>
        {paid && (
          <SettingsBlock className="flex items-center gap-2 text-sm">
            {paid === 'confirming' && <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />}{t(`add.${paid}`)}
          </SettingsBlock>
        )}
      </div>
      {wallet.topup && paid !== 'confirming' && <AddMoney topup={wallet.topup} onOpening={opening} onClosed={closed} onPaid={() => void awaitMoney()} />}
      {wallet.on && <Limits wallet={wallet} onSaved={show} />}
      <History version={`${wallet.balance_paise}:${wallet.last_topup}`} />
    </SettingsGroup>
  );
}

'use client';

// Workspace › Plan and features: the prepaid calling balance (GET and POST /api/platform/tenants/:id/voice-wallet;
// permission 'billing'). Staff add free credit, take money to correct a mistake, take a refund from the balance (the
// money itself is paid back in Razorpay's own dashboard, so the amount with GST and the payment id are shown), and ask
// Razorpay again about a top-up. Each form carries one request id for its whole life: a double click, a retry after a
// lost answer or a new sign-in code never books twice. Every change needs a reason and is in both audit trails.

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { PlatformVoiceTopup, PlatformVoiceWallet, PlatformVoiceWalletEntry } from '@/types/platform';
import { toMinor, withGst } from '../../../_components/console-model';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, Facts, StatusMessage, StatusPill, Td, Th, Tr, type Tone,
} from '../../../_components/console-ui';
import { platformApi, useErrorText, usePlatformData } from '../../../_components/platform-api';
import { RupeesField, useRupees, VOICE_REASON_MIN, VoiceReasonField } from '../../../_components/voice-money';

const ERRORS = ['invalid', 'reason_required', 'invalid_wallet_entry', 'wallet_request_reused', 'unknown_topup', 'wallet_refund_too_high',
  'wallet_balance_too_low', 'unknown_account', 'not_configured', 'provider_rejected', 'provider_unavailable', 'rate_limited'] as const;
const TOPUP_TONE: Record<PlatformVoiceTopup['status'], Tone> = { created: 'amber', paid: 'green', failed: 'red', expired: 'neutral' };

export type WalletAction = { action: 'credit' | 'correction' } | { action: 'refund' | 'check'; topup: PlatformVoiceTopup };

const freePaise = (wallet: PlatformVoiceWallet) => Math.max(0, wallet.balancePaise - wallet.heldPaise);
/** The most a refund of this top-up can take now, in whole rupees. */
const refundMax = (wallet: PlatformVoiceWallet, topup: PlatformVoiceTopup) =>
  (topup.status === 'paid' ? Math.max(0, Math.floor(Math.min(freePaise(wallet), topup.leftPaise) / 100) * 100) : 0);

export function VoiceWalletCard({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.voiceWallet');
  const path = `/api/platform/tenants/${encodeURIComponent(accountId)}/voice-wallet`;
  const { data, error, retry } = usePlatformData<PlatformVoiceWallet>(path);
  const [open, setOpen] = useState<{ wallet: PlatformVoiceWallet; action: WalletAction } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="voice-wallet">
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />
        : !data ? <CardSkeleton count={1} lines={5} />
          : <WalletView wallet={data} onAction={(action) => { setMessage(null); setOpen({ wallet: data, action }); }} />}
      {message && <StatusMessage>{message}</StatusMessage>}
      {open && (
        <WalletDialog path={path} wallet={open.wallet} action={open.action}
          onClose={(result) => {
            setOpen(null);
            if (result.message) setMessage(result.message);
            // Also after a failed try that was then closed: its outcome may be unknown, and the history shows it.
            if (result.sent) retry();
          }} />
      )}
    </div>
  );
}

export function WalletView({ wallet, onAction }: { wallet: PlatformVoiceWallet; onAction: (action: WalletAction) => void }) {
  const t = useTranslations('Platform.voiceWallet');
  const rupees = useRupees();
  const free = freePaise(wallet);
  const topupOf = (entry: PlatformVoiceWalletEntry) => wallet.topups.find((topup) => topup.id === entry.topupId);
  const detail = (entry: PlatformVoiceWalletEntry) => {
    if (entry.kind === 'call' && entry.seconds !== null && entry.paisePerMinute !== null)
      return t('callDetail', { seconds: entry.seconds, price: rupees(entry.paisePerMinute) });
    const topup = entry.kind === 'refund' ? topupOf(entry) : undefined;
    return topup ? <>{t('refundDetail', { gross: rupees(withGst(-entry.paise, topup)) })} <Id>{topup.paymentId}</Id></> : '-';
  };
  return (
    <ConsoleSection title={t('title')} description={t('help')} bodyClassName="flex flex-col gap-5"
      action={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={() => onAction({ action: 'credit' })}>{t('actions.credit')}</Button>
          <Button type="button" variant="ghost" size="sm" disabled={free === 0} onClick={() => onAction({ action: 'correction' })}>{t('actions.correction')}</Button>
        </>
      )}>
      {!wallet.walletOn && <p className="text-callout text-muted-foreground">{t('switchOff')}</p>}
      {!wallet.matches && (
        <p role="alert" className="text-callout flex gap-2.5 rounded-control border border-red-500/25 bg-red-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{t('mismatch')}
        </p>
      )}
      <Facts columns={3} items={[
        [t('balance'), <span key="b" className="text-title-3 tabular-nums">{rupees(wallet.balancePaise)}</span>],
        [t('free'), rupees(free)],
        [t('held'), wallet.openHolds > 0 ? t('heldCalls', { amount: rupees(wallet.heldPaise), count: wallet.openHolds }) : rupees(wallet.heldPaise)],
        [t('dailyCap'), wallet.dailyCapPaise === null ? t('noCap') : rupees(wallet.dailyCapPaise)],
        [t('monthlyCap'), wallet.monthlyCapPaise === null ? t('noCap') : rupees(wallet.monthlyCapPaise)],
      ]} />

      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="text-callout text-foreground font-semibold">{t('topups')}</h3>
        {wallet.topups.length === 0 ? <p className="text-callout text-muted-foreground">{t('noTopups')}</p> : (
          <ConsoleTable label={t('topups')} testId="voice-wallet-topups">
            <thead>
              <tr>
                <Th>{t('columns.when')}</Th><Th>{t('columns.status')}</Th><Th align="right">{t('columns.credit')}</Th><Th align="right">{t('columns.charge')}</Th>
                <Th align="right">{t('columns.left')}</Th><Th>{t('columns.payment')}</Th><Th><span className="sr-only">{t('columns.actions')}</span></Th>
              </tr>
            </thead>
            <tbody>
              {wallet.topups.map((topup) => (
                <Tr key={topup.id} testId="voice-wallet-topup">
                  <Td className="whitespace-nowrap"><ConsoleDate value={topup.paidAt ?? topup.createdAt} time /></Td>
                  <Td><StatusPill tone={TOPUP_TONE[topup.status]}>{t(`statuses.${topup.status}`)}</StatusPill></Td>
                  <Td align="right">{rupees(topup.creditPaise)}</Td>
                  <Td align="right">{rupees(topup.chargePaise)}</Td>
                  <Td align="right">{rupees(Math.max(0, topup.leftPaise))}</Td>
                  <Td><span className="flex flex-col gap-0.5"><Id>{topup.paymentId}</Id><Id>{topup.orderId}</Id></span></Td>
                  <Td>
                    <span className="flex flex-wrap justify-end gap-1.5">
                      {refundMax(wallet, topup) > 0 && (
                        <Button type="button" variant="outline" size="sm" onClick={() => onAction({ action: 'refund', topup })}>{t('actions.refund')}</Button>
                      )}
                      {topup.orderId && <Button type="button" variant="ghost" size="sm" onClick={() => onAction({ action: 'check', topup })}>{t('actions.check')}</Button>}
                    </span>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="text-callout text-foreground font-semibold">{t('entries')}</h3>
        {wallet.entries.length === 0 ? <p className="text-callout text-muted-foreground">{t('noEntries')}</p> : (
          <ConsoleTable label={t('entries')} testId="voice-wallet-entries">
            <thead><tr><Th>{t('columns.when')}</Th><Th>{t('columns.kind')}</Th><Th align="right">{t('columns.amount')}</Th><Th>{t('columns.detail')}</Th></tr></thead>
            <tbody>
              {wallet.entries.map((entry) => (
                <Tr key={entry.seq}>
                  <Td className="whitespace-nowrap"><ConsoleDate value={entry.createdAt} time /></Td>
                  <Td>{t(`kinds.${entry.kind}`)}</Td>
                  <Td align="right">{rupees(entry.paise)}</Td>
                  <Td className="text-muted-foreground">{detail(entry)}</Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        )}
        {(wallet.entries.length >= 50 || wallet.topups.length >= 50) && <p className="text-footnote text-muted-foreground">{t('newest')}</p>}
      </div>
    </ConsoleSection>
  );
}

const Id = ({ children }: { children: string | null }) => (children ? <span className="font-mono text-xs break-all">{children}</span> : null);

function WalletDialog({ path, wallet, action, onClose }: {
  path: string; wallet: PlatformVoiceWallet; action: WalletAction; onClose: (result: { sent: boolean; message?: string }) => void;
}) {
  const t = useTranslations('Platform.voiceWallet');
  const rupees = useRupees();
  const errorText = useErrorText();
  const [requestId] = useState(() => crypto.randomUUID());
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kind = action.action;
  const paise = toMinor(amount);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setSent(true);
    setError(null);
    try {
      const body = walletBody(action, paise, requestId, reason);
      const answer = await platformApi<{ result?: string }>(path, { body });
      onClose({ sent: true, message: kind === 'check' ? t(`checked.${answer.result}`)
        : t(`saved.${kind}`, { amount: rupees(paise ?? 0), ...(action.action === 'refund'
          ? { gross: rupees(withGst(paise ?? 0, action.topup)), payment: action.topup.paymentId ?? '-' } : {}) }) });
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose({ sent }); }}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{t(`dialogs.${kind}.title`)}</DialogTitle>
            <DialogDescription>{t(`dialogs.${kind}.help`)}</DialogDescription>
          </DialogHeader>
          <WalletFields wallet={wallet} action={action} amount={amount} reason={reason} onAmount={setAmount} onReason={setReason} />
          {error && <StatusMessage tone="error">{error}</StatusMessage>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onClose({ sent })}>{t('cancel')}</Button>
            <Button type="submit" disabled={busy || !amountOk(wallet, action, paise) || reason.trim().length < VOICE_REASON_MIN}>{t(`dialogs.${kind}.confirm`)}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What the server is sent. */
export function walletBody(action: WalletAction, paise: number | null, requestId: string, reason: string) {
  if (action.action === 'check') return { action: 'check', topupId: action.topup.id, reason: reason.trim() };
  return { action: action.action, paise, requestId, reason: reason.trim(), ...(action.action === 'refund' ? { topupId: action.topup.id } : {}) };
}

/** The server decides; this only keeps a form that would be refused from being sent. */
export function amountOk(wallet: PlatformVoiceWallet, action: WalletAction, paise: number | null): boolean {
  if (action.action === 'check') return true;
  if (paise === null) return false;
  if (action.action === 'refund') return paise % 100 === 0 && paise <= refundMax(wallet, action.topup);
  return action.action === 'credit' || paise <= freePaise(wallet);
}

export function WalletFields({ wallet, action, amount, reason, onAmount, onReason }: {
  wallet: PlatformVoiceWallet; action: WalletAction; amount: string; reason: string; onAmount: (value: string) => void; onReason: (value: string) => void;
}) {
  const t = useTranslations('Platform.voiceWallet');
  const tm = useTranslations('Platform.voice.money');
  const rupees = useRupees();
  const paise = toMinor(amount);
  const hint = action.action === 'refund' ? `${t('wholeRupees')} ${t('amountMax', { amount: rupees(refundMax(wallet, action.topup)) })}`
    : action.action === 'correction' ? t('amountMax', { amount: rupees(freePaise(wallet)) }) : undefined;
  return (
    <>
      {action.action !== 'check' && <RupeesField id="voice-wallet-amount" label={tm('amount')} value={amount} hint={hint} onChange={onAmount} />}
      {action.action === 'refund' && paise !== null && amountOk(wallet, action, paise) && (
        <p className="text-callout rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5" data-testid="voice-wallet-refund-gross">
          {t('refundPays', { amount: rupees(withGst(paise, action.topup)) })} <Id>{action.topup.paymentId}</Id>
        </p>
      )}
      <VoiceReasonField id="voice-wallet-reason" value={reason} onChange={onReason} />
    </>
  );
}

'use client';

// Settings → WhatsApp: the workspace's connected numbers with their label,
// status and default badge, which one the page shows, and admin actions (make
// default, rename, disconnect). The shown number's ids, quality and limit sit
// in its summary card (number-summary-card.tsx). Changes go through /api/whatsapp/numbers/[id];
// nothing here ever sees a token. A disconnected number stays listed (its
// conversations, campaigns and flows keep it) until the same Phone Number ID
// is connected again.

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { useAreaAccess } from '@/hooks/use-area';
import { useFeature } from '@/hooks/use-feature';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { atLeast } from '@/lib/auth/member-access';
import { toast } from 'sonner';
import { AtSign, Check, Loader2, Pencil, Star, Trash2, Unplug, X } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { useLimitUsage } from '@/lib/billing/client';
import { cn } from '@/lib/utils';
import { ACCOUNT_ISSUE_EVENTS } from '@/lib/whatsapp/account-issue';
import { embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { COEXISTENCE_OFFBOARD_EVENTS } from '@/lib/whatsapp/phone-app-activity';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsMoreMenu } from '../settings-row';
import { EmbeddedSignupButton } from './embedded-signup-button';
import { NumberCallingRow } from './number-calling-row';
import { NumberMarketingRouteRow } from './number-marketing-route-row';
import { numberLabel, type WhatsAppNumberDto } from './use-whatsapp-numbers';
import { UsernameDialog } from './username-dialog';
import { WHATSAPP_MANAGER_URL } from './finish-setup-checklist';

/** A Meta verification or review enum as one of the shown words. */
export function accountStatusKey(status: string): 'verified' | 'approved' | 'pending' | 'notVerified' | 'rejected' | 'unknown' {
  const s = status.toUpperCase();
  if (s === 'VERIFIED') return 'verified';
  if (s === 'APPROVED') return 'approved';
  if (s.startsWith('PENDING')) return 'pending';
  if (s === 'NOT_VERIFIED') return 'notVerified';
  if (['REJECTED', 'FAILED', 'REVOKED', 'EXPIRED', 'INELIGIBLE', 'DECLINED'].includes(s)) return 'rejected';
  return 'unknown';
}

export const QUALITY_CLASSES: Record<string, string> = {
  GREEN: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/20 dark:text-emerald-400',
  YELLOW: 'bg-amber-500/10 text-amber-800 border-amber-500/20 dark:text-amber-400',
  RED: 'bg-red-500/10 text-red-700 border-red-500/20 dark:text-red-400',
  UNKNOWN: 'bg-muted text-muted-foreground border-border',
};

export const qualityKey = (q: string | null) => (q && q in QUALITY_CLASSES ? q : 'UNKNOWN');

/** "1K per day", "Unlimited" or "Unknown" for a Meta messaging limit tier. */
export function tierText(tier: string | null, t: ReturnType<typeof useTranslations<'whatsappNumbers'>>): string {
  if (!tier) return t('settings.unknown');
  const limit = tier.replace(/^TIER_/, '');
  return limit === 'UNLIMITED' ? t('settings.tierUnlimited') : t('settings.tierPerDay', { limit });
}

const PHONE_APP_LEVEL_CLASSES = {
  ok: undefined,
  warn: 'text-amber-600 dark:text-amber-400',
  danger: 'text-red-600 dark:text-red-400',
} as const;

/** What Settings says about a coexistence number's contacts and history import. */
export function coexistenceHistoryKey(c: NonNullable<WhatsAppNumberDto['coexistence']>): string {
  const history = c.history ?? 'pending';
  if (history === 'importing' || history === 'requested' || history === 'pending' || history === 'dispatching') return 'coexistence.historyImporting';
  if (history === 'complete') return 'coexistence.historyComplete';
  if (history === 'declined') return 'coexistence.historyDeclined';
  return 'coexistence.historyProblem';
}

export function CoexistenceStatus({ coexistence }: { coexistence: NonNullable<WhatsAppNumberDto['coexistence']> }) {
  const t = useTranslations('whatsappNumbers');
  const key = coexistenceHistoryKey(coexistence);
  const activity = coexistence.phone_app;
  const contactsProblem = coexistence.contacts === 'failed' || coexistence.contacts === 'uncertain';
  return (
    <div data-testid="whatsapp-number-coexistence" className="text-muted-foreground space-y-0.5 text-xs">
      <p>
        <span className="border-border text-foreground mr-1.5 rounded-full border px-2 py-0.5 text-[10px]">{t('coexistence.badge')}</span>
        {t(key, { progress: coexistence.history_progress ?? 0 })}
      </p>
      {contactsProblem && <p className="text-amber-600 dark:text-amber-400">{t('coexistence.contactsProblem')}</p>}
      <p>{t('coexistence.keepOpen')}</p>
      {activity && (
        <>
          <p data-testid="whatsapp-number-phone-app-activity" data-level={activity.level} role={activity.level === 'ok' ? undefined : 'status'} className={PHONE_APP_LEVEL_CLASSES[activity.level]}>
            {t(activity.seen ? 'coexistence.lastActivity' : 'coexistence.noActivity', { days: activity.days })}
          </p>
          <p>{t('coexistence.activityNote')}</p>
        </>
      )}
    </div>
  );
}

interface NumbersListProps {
  numbers: WhatsAppNumberDto[];
  selectedId: string | null;
  /** The number whose reconnect steps the page already shows above the list: its row says only that it is needed. */
  explainedId?: string;
  canEdit: boolean;
  /** A PIN generated while reconnecting; the page shows it once. */
  onPin: (pin: string) => void;
  onSelect: (id: string) => void;
  /** After a change: reload the list (and the form when the selected number went away). */
  onChanged: (change: { removedId?: string }) => Promise<void> | void;
  /** The header button that adds a number (the connect chooser). */
  action?: ReactNode;
}

export function NumbersList({ numbers, selectedId, explainedId, canEdit, onSelect, onChanged, onPin, action }: NumbersListProps) {
  const t = useTranslations('whatsappNumbers');
  const { formatWith } = useWorkspaceTime();
  const confirm = useConfirm();
  const { limited, roleFor } = useAreaAccess();
  const mayCallSettings = useFeature('calls.settings');
  const callsAdmin = mayCallSettings && (!limited || atLeast(roleFor('calls'), 'admin'));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  // The number whose WhatsApp username is open; it stays set while the window slides away.
  const [username, setUsername] = useState<{ number: WhatsAppNumberDto; open: boolean } | null>(null);
  // "2 of 3 numbers used" against the plan, with two or more numbers (one number looks as before);
  // no line when the plan is unlimited.
  const planUsage = useLimitUsage('whatsapp_numbers', numbers.length);
  const usage = numbers.length > 1 ? planUsage : null;

  // "Reconnect with Facebook" reuses Embedded Signup: the same Phone Number ID updates its row
  // in place with a fresh token, which clears the reconnect state.
  const reconnectRef = useRef<(() => void) | null>(null);
  const canReconnect = embeddedSignupPublicConfig() !== null;
  const anyNeedsReconnect = numbers.some((n) => n.needs_reconnect && !n.removed);

  async function change(n: WhatsAppNumberDto, init: RequestInit): Promise<Record<string, unknown> | null> {
    setBusyId(n.id);
    try {
      const res = await authFetch(`/api/whatsapp/numbers/${encodeURIComponent(n.id)}`, init);
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(typeof body.error === 'string' ? body.error : t('settings.actionFailed'));
        return null;
      }
      return body;
    } catch {
      toast.error(t('settings.actionFailed'));
      return null;
    } finally {
      setBusyId(null);
    }
  }

  const patch = (n: WhatsAppNumberDto, body: Record<string, unknown>) =>
    change(n, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function makeDefault(n: WhatsAppNumberDto) {
    if (await patch(n, { is_default: true })) {
      toast.success(t('settings.defaultChanged', { name: numberLabel(n, t) }));
      await onChanged({});
    }
  }

  async function saveName(n: WhatsAppNumberDto) {
    if (await patch(n, { display_name: draftName.trim() || null })) {
      toast.success(t('settings.renamed'));
      setRenamingId(null);
      await onChanged({});
    }
  }

  async function disconnect(n: WhatsAppNumberDto, release = false) {
    const confirmed = release
      ? await confirm({
          title: t('settings.releaseConfirmTitle', { name: numberLabel(n, t) }),
          body: t('settings.releaseConfirmBody'),
          confirmLabel: t('settings.releaseConfirm'),
          destructive: true,
        })
      : await confirm({ title: t('settings.disconnectConfirmHold', { name: numberLabel(n, t), isDefault: String(n.is_default) }), confirmLabel: t('settings.disconnect'), destructive: true });
    if (!confirmed) return;
    const body = await change(n, release
      ? { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ release_number: true }) }
      : { method: 'DELETE' });
    if (!body) return;
    // The server says what happened: new default, flows drafted, campaigns held.
    if (typeof body.message === 'string' && body.message) {
      toast.success(body.message, { duration: 10_000 });
    } else {
      const paused = typeof body.paused_flows === 'number' ? body.paused_flows : 0;
      toast.success(paused > 0 ? t('settings.disconnectedPaused', { count: paused }) : t('settings.disconnected'));
    }
    await onChanged({ removedId: n.id });
  }

  // The marketing-delivery explanations show under the first connected number only.
  const firstLiveId = numbers.find((n) => !n.removed && n.status === 'connected')?.id;

  return (
    <SettingsGroup
      title={t('settings.title')}
      action={action}
      footer={usage ? <>{t('settings.description')}<span className="block">{t('numbersUsed', { used: usage.used, limit: usage.limit })}</span></> : t('settings.description')}
    >
        {canEdit && canReconnect && anyNeedsReconnect && (
          <EmbeddedSignupButton canEdit onConnected={() => void onChanged({})} onPin={onPin} openRef={reconnectRef} />
        )}
        {numbers.length === 0 && <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center px-4 py-3 text-sm text-muted-foreground')}>{t('settings.empty')}</div>}
        {numbers.map((n) => {
          const explain = n.id === firstLiveId;
          const selected = n.id === selectedId;
          // Only the number being shown lists its own settings, so several numbers stay a short list. Problems always show.
          const open = !n.removed && (selected || numbers.length === 1);
          const busy = busyId === n.id;
          return (
            <div
              key={n.id}
              data-testid="whatsapp-number-row"
              // Like a macOS System Settings group: the number's name and actions on one line, then each of its
              // settings as its own row (name and grey note on the left, the switch on the right).
              className={cn(SETTINGS_ROW_HAIRLINE, 'px-4 py-3', selected && 'bg-foreground/[0.03]')}
            >
              <div className="flex min-h-9 flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                {renamingId === n.id ? (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => { e.preventDefault(); void saveName(n); }}
                  >
                    <Input
                      autoFocus
                      value={draftName}
                      maxLength={200}
                      placeholder={t('settings.renamePlaceholder')}
                      aria-label={t('settings.rename')}
                      onChange={(e) => setDraftName(e.target.value)}
                      className="bg-muted h-8 text-sm"
                    />
                    <Button type="submit" size="icon" variant="ghost" className="size-8" disabled={busy} aria-label={t('settings.save')}>
                      {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                    </Button>
                    <Button type="button" size="icon" variant="ghost" className="size-8" onClick={() => setRenamingId(null)} aria-label={t('settings.cancel')}>
                      <X className="size-4" />
                    </Button>
                  </form>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-foreground truncate text-sm font-medium">{numberLabel(n, t)}</span>
                    {n.is_default && (
                      <span className="bg-primary/10 text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary border-primary/20 rounded-full border px-2 py-0.5 text-xs font-medium">
                        {t('defaultBadge')}
                      </span>
                    )}
                    {!(n.needs_reconnect && !n.removed) && <span
                      className={cn(
                        'rounded-full border px-2 py-0.5 text-xs',
                        n.status === 'connected'
                          ? 'border-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                          : 'border-red-500/20 text-red-700 dark:text-red-400'
                      )}
                    >
                      {n.status === 'connected' ? t('settings.statusConnected') : t('settings.statusDisconnected')}
                    </span>}
                  </div>
                )}
              </div>
              {/* View is the row's one action; default, rename and disconnect sit in its more menu. */}
              <div className="flex items-center gap-1">
                {busy && <Loader2 className="text-muted-foreground size-4 animate-spin" />}
                <Button
                  variant={selected ? 'secondary' : 'ghost'}
                  size="sm"
                  onClick={() => onSelect(n.id)}
                  aria-pressed={selected}
                >
                  {selected && <Check className="size-4" aria-hidden />}
                  {selected ? t('settings.selected') : t('settings.select')}
                </Button>
                {/* Without the right to edit only the username is left, which every member may read. */}
                <span className="contents" data-number-menu={n.id}>
                  <SettingsMoreMenu
                    actions={[
                      { label: t('settings.makeDefault'), icon: Star, disabled: busy, hidden: !canEdit || n.is_default || n.removed, onSelect: () => void makeDefault(n) },
                      { label: t('settings.rename'), icon: Pencil, disabled: busy, hidden: !canEdit || renamingId === n.id,
                        onSelect: () => { setRenamingId(n.id); setDraftName(n.display_name ?? ''); } },
                      { label: t('username.menu'), icon: AtSign, hidden: !n.username, onSelect: () => setUsername({ number: n, open: true }) },
                      { label: t('settings.disconnect'), icon: Trash2, destructive: true, disabled: busy, hidden: !canEdit || n.removed, onSelect: () => void disconnect(n) },
                      { label: t('settings.releaseNumber'), icon: Unplug, destructive: true, disabled: busy, hidden: !canEdit || n.removed, onSelect: () => void disconnect(n, true) },
                    ]}
                  />
                </span>
              </div>
              </div>
              <div className="mt-1 space-y-1 empty:hidden">
                {n.removed && <p className="text-muted-foreground text-xs">{t('settings.removedHint')}</p>}
                {n.needs_reconnect && !n.removed && (
                  <div role="status" data-testid="whatsapp-number-reconnect" className="flex flex-wrap items-center gap-2 text-xs text-red-600 dark:text-red-400">
                    <span className="font-medium">{t('settings.reconnectNeeded')}</span>
                    {n.id !== explainedId && <span>{t('settings.reconnectHint')}</span>}
                    {canEdit && canReconnect && (
                      <Button size="sm" variant="secondary" className="h-7" disabled={busy} onClick={() => reconnectRef.current?.()}>
                        {t('settings.reconnectWithFacebook')}
                      </Button>
                    )}
                  </div>
                )}
                {n.coexistence && open && <CoexistenceStatus coexistence={n.coexistence} />}
              </div>
              {open && (
                <div className="mt-2 divide-y divide-separator border-t border-separator empty:hidden">
                  <NumberCallingRow number={n} canEdit={canEdit && callsAdmin} onChanged={() => void onChanged({})} />
                  <NumberMarketingRouteRow number={n} canEdit={canEdit} explain={explain} />
                </div>
              )}
              <div className="mt-2 space-y-1 empty:hidden">
                {n.account_issue && ACCOUNT_ISSUE_EVENTS.has(n.account_issue.event) && (
                  <p role="status" data-testid="whatsapp-number-meta-issue" className="text-xs text-red-600 dark:text-red-400">
                    {t(`settings.metaIssue.${n.account_issue.event}`)}
                    {n.account_issue.detail ? ` ${t('settings.metaIssue.detail', { detail: n.account_issue.detail })}` : ''}
                    {n.account_issue.until
                      ? ` ${t('settings.metaIssue.until', { date: formatWith(n.account_issue.until, { dateStyle: 'medium', timeStyle: 'short' }) })}`
                      : ''}
                    {n.coexistence && COEXISTENCE_OFFBOARD_EVENTS.has(n.account_issue.event) ? ` ${t('coexistence.disconnectHint')}` : ''}
                  </p>
                )}
                {n.payment_method_status === 'missing' && !n.removed && (
                  <p role="status" data-testid="whatsapp-number-payment-missing" className="text-xs text-red-600 dark:text-red-400">
                    {t('settings.paymentMissing')}{' '}
                    <a href={WHATSAPP_MANAGER_URL} target="_blank" rel="noopener noreferrer" className="font-medium underline-offset-2 hover:underline">
                      {t('settings.openWhatsAppManager')}
                      <span className="sr-only"> {t('setup.opensInNewTab')}</span>
                    </a>
                  </p>
                )}
              </div>
            </div>
          );
        })}
        {username && (
          <UsernameDialog
            key={username.number.id}
            numberId={username.number.id}
            numberName={numberLabel(username.number, t)}
            open={username.open}
            onOpenChange={(open) => setUsername({ ...username, open })}
            canEdit={canEdit}
            finalFocus={() => document.querySelector<HTMLElement>(`[data-number-menu="${username.number.id}"] button`) ?? true}
          />
        )}
    </SettingsGroup>
  );
}

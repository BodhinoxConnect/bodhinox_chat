'use client';

/**
 * Settings > Instagram (Phase 11, design section 4). Owner: T2.
 *
 * While Instagram is off on this deployment the card only says so, with the
 * reason, and nothing here contacts Instagram. When it is on, the page is laid
 * out like Settings > WhatsApp: a list of accounts with their status and the
 * matching action (access expired -> Reconnect, permission missing -> names the
 * feature and scopes, disconnected -> Connect), and a summary card for the
 * account being viewed (instagram-summary-card.tsx). Members see everything
 * read-only. No token ever reaches the browser.
 *
 * Connect starts Instagram API with Unified Login when it is configured (the
 * only option on newer Meta apps), else Instagram Login. When the Unified Page
 * configuration is also set, Connect opens a chooser (linked to a Facebook
 * Page, recommended, or Instagram only). A row's Reconnect follows how that
 * account was connected, falling back to the main Connect when its own way is
 * not configured here. A Unified account with no Page and no message yet gets
 * a gentle check with a "Reconnect with Facebook Page" action.
 */

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Check, Loader2, RefreshCw, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { InstagramConnectChooser, chooserOptions } from '@/components/settings/instagram-connect-chooser';
import { InstagramPageLogin } from '@/components/settings/instagram-page-login';
import { InstagramSummaryCard, accountHandle } from '@/components/settings/instagram-summary-card';
import { InstagramUnifiedPicker } from '@/components/settings/instagram-unified-picker';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import type { InstagramAccountView } from '@/lib/instagram/connection';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { cn } from '@/lib/utils';
import { useLimitUsage } from '@/lib/billing/client';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsLoading, SettingsMoreMenu, SettingsSwitchRow } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { ChannelEnableRow, useChannelEnabled } from './channel-enable-row';

type Status =
  | { enabled: false; reason: 'flag_off' | 'not_configured'; accounts: [] }
  | {
    enabled: true; appId: string; humanAgentEnabled: boolean; pageLoginAvailable?: boolean; accounts: InstagramAccountView[];
    instagramLoginAvailable?: boolean; unifiedAvailable?: boolean; unifiedPageAvailable?: boolean;
    multiConnectEnabled?: boolean;
  };

/** How a connect starts: Instagram Login, Unified Login (optionally with the Page configuration), or the Facebook Page login. */
export type ConnectMethod = 'instagram_login' | 'unified' | 'unified_page' | 'facebook_page';

/** ?code= values the callback can send (kept in step with CALLBACK_ERROR_CODES). */
const CALLBACK_CODES = new Set([
  'instagram_not_enabled', 'signed_out', 'forbidden', 'denied', 'state_mismatch', 'invalid_request', 'account_in_use',
  'limit_reached', 'feature_unavailable', 'instagram_token_invalid', 'meta_error', 'save_failed', 'instagram_permission_missing',
]);
const AUTHORIZE_PREFIX = 'https://www.instagram.com/oauth/authorize';
const FACEBOOK_PREFIX = 'https://www.facebook.com/';

/** Each method's start route, body and the only URL prefix the browser may be sent to. */
export const START: Record<ConnectMethod, { path: string; prefix: string }> = {
  instagram_login: { path: '/api/instagram/connect', prefix: AUTHORIZE_PREFIX },
  unified: { path: '/api/instagram/unified/start', prefix: FACEBOOK_PREFIX },
  unified_page: { path: '/api/instagram/unified/start', prefix: FACEBOOK_PREFIX },
  facebook_page: { path: '/api/instagram/page-login/start', prefix: FACEBOOK_PREFIX },
};

type EnabledStatus = Extract<Status, { enabled: true }>;

/** The header's Connect: Unified Login when configured, else Instagram Login. */
export function defaultMethod(status: EnabledStatus): ConnectMethod {
  return status.unifiedAvailable ? 'unified' : 'instagram_login';
}

/** A row's Reconnect: the way the account was connected, when this deployment still offers it, else the header's. */
export function reconnectMethod(status: EnabledStatus, account: Pick<InstagramAccountView, 'connectionKind' | 'facebookPageId'>): ConnectMethod {
  if (account.connectionKind === 'unified' && status.unifiedAvailable)
    return account.facebookPageId && status.unifiedPageAvailable ? 'unified_page' : 'unified';
  if (account.connectionKind === 'facebook_page' && status.pageLoginAvailable) return 'facebook_page';
  if (account.connectionKind === 'instagram_login' && status.instagramLoginAvailable !== false) return 'instagram_login';
  return defaultMethod(status);
}

/** A Unified account with no Page that has not received a message yet: DMs may need the Page (gentle check, not an error). */
export function needsPageCheck(account: Pick<InstagramAccountView, 'connectionKind' | 'facebookPageId' | 'lastWebhookAt' | 'status'>): boolean {
  return account.connectionKind === 'unified' && !account.facebookPageId && !account.lastWebhookAt && account.status === 'active';
}

const EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

/** Instagram Login access renews by itself; its expiry is worth a line only once it is within 7 days (renewal is failing). */
export function showsExpiry(
  account: Pick<InstagramAccountView, 'connectionKind' | 'accessExpiresAt' | 'status'>,
  now: number = Date.now(),
): boolean {
  if (account.status === 'disconnected' || account.connectionKind !== 'instagram_login' || !account.accessExpiresAt) return false;
  const expires = Date.parse(account.accessExpiresAt);
  return Number.isFinite(expires) && expires - now <= EXPIRY_WARNING_MS;
}
const call = instagramCall;

export function InstagramCard() {
  const t = useTranslations('Settings.instagram');
  const enabled = useChannelEnabled('instagram');
  return (
    <section>
      <SettingsPanelHead
        title={t('title')}
        icon={<ChannelGlyph channel="instagram" className="size-8" />}
        description={t('description')}
      />
      <div className="space-y-6">
        <ChannelEnableRow channel="instagram" />
        {/* Instagram off for this workspace: only the switch above, nothing is loaded. */}
        {enabled === null ? <SettingsLoading rows={2} /> : enabled ? <InstagramCardBody /> : null}
      </div>
    </section>
  );
}

function InstagramCardBody() {
  const t = useTranslations('Settings.instagram');
  const tAccounts = useTranslations('Instagram.accountPicker');
  const confirm = useConfirm();
  const { accountRole } = useAuth();
  const canEdit = !!accountRole && hasMinRole(accountRole, 'admin');
  const searchParams = useSearchParams();
  const [status, setStatus] = useState<Status | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [withComments, setWithComments] = useState(true);
  const [choosing, setChoosing] = useState(false);
  const [shownId, setShownId] = useState<string | null>(null);

  const failure = useCallback((json: Record<string, unknown>): void => {
    toast.error(typeof json.message === 'string' ? json.message : t('errors.generic'));
  }, [t]);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const { ok, json } = await call('/api/instagram/status');
      if (!ok) throw new Error('load');
      setStatus(json as unknown as Status);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const outcome = searchParams.get('instagram');
  const outcomeCode = searchParams.get('code');
  useEffect(() => {
    if (outcome === 'connected') toast.success(t('connected'));
    else if (outcome === 'error')
      toast.error(outcomeCode && CALLBACK_CODES.has(outcomeCode) ? t(`callbackErrors.${outcomeCode}`) : t('connectFailed'));
  }, [outcome, outcomeCode, t]);

  const connect = async (method: ConnectMethod) => {
    setBusy(method === 'unified_page' ? 'connect:page' : 'connect');
    const { path, prefix } = START[method];
    const body = method === 'instagram_login' ? { comments: withComments } : method === 'unified_page' ? { page: true } : {};
    try {
      const { ok, json } = await call(path, jsonInit('POST', body));
      if (!ok) {
        failure(json);
        setBusy(null);
        setChoosing(false);
        return;
      }
      if (typeof json.url !== 'string' || !json.url.startsWith(prefix)) throw new Error('url');
      window.location.assign(json.url);
    } catch {
      toast.error(t('connectFailed'));
      setBusy(null);
      setChoosing(false);
    }
  };

  const replaceAccount = (account: InstagramAccountView) =>
    setStatus((current) => current?.enabled
      ? { ...current, accounts: current.accounts.map((a) => (a.id === account.id ? account : a)) }
      : current);

  const disconnect = async (account: InstagramAccountView) => {
    if (!(await confirm({ title: t('disconnectConfirm', { username: account.username ?? account.igUserId }), confirmLabel: t('disconnect'), destructive: true }))) return;
    setBusy(`disconnect:${account.id}`);
    try {
      const { ok, json } = await call(`/api/instagram/accounts/${account.id}`, jsonInit('DELETE'));
      if (!ok) return failure(json);
      replaceAccount(json.account as InstagramAccountView);
      toast.success(t('disconnected'));
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setBusy(null);
    }
  };

  const checkNow = async (account: InstagramAccountView) => {
    setBusy(`health:${account.id}`);
    try {
      const { ok, json } = await call(`/api/instagram/accounts/${account.id}/health`, jsonInit('POST'));
      if (!ok) return failure(json);
      replaceAccount(json.account as InstagramAccountView);
      toast.success(t('healthChecked'));
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setBusy(null);
    }
  };

  const accounts = status?.enabled ? status.accounts : [];
  const live = accounts.filter((a) => a.status !== 'disconnected');
  // The summary card's account: the one picked with View, else the first connected one.
  const shown = accounts.find((a) => a.id === shownId) ?? live[0] ?? accounts[0] ?? null;
  // "2 of 5 accounts used" against the plan, with two or more accounts (one account looks as before);
  // no line when the plan is unlimited (or Instagram is off).
  const usage = useLimitUsage('instagram_accounts', live.length);
  const usageLine = usage && status?.enabled && accounts.length > 1
    ? <span className="block">{tAccounts('accountsUsed', { used: usage.used, limit: usage.limit })}</span>
    : null;
  const enabled = status?.enabled ? status : null;
  const memberReadOnly = enabled && !canEdit ? <span className="block">{t('memberReadOnly')}</span> : null;
  // The comments switch is an Instagram Login choice; a Unified Login configuration fixes its own permissions.
  const showCommentsSwitch = !!enabled && defaultMethod(enabled) === 'instagram_login';
  // One Connect button: the chooser when there is more than one way, else straight to the only one.
  const options = enabled ? chooserOptions(enabled) : [];
  const startConnect = () => (options.length > 1 ? setChoosing(true) : void connect(options[0]));
  const connecting = busy === 'connect' || busy === 'connect:page';

  return (
    <div className="space-y-6">
      <SettingsGroup
        title={t('accountsTitle')}
        footer={memberReadOnly || usageLine ? <>{memberReadOnly}{usageLine}</> : undefined}
        action={enabled && canEdit ? (
          <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={startConnect} disabled={!!busy}>
            {connecting && <Loader2 className="size-3.5 animate-spin" />}
            {connecting ? t('connecting') : live.length ? t('connectAnother') : t('connect')}
          </Button>
        ) : undefined}
      >
        {loadFailed && <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>}
        {!status && !loadFailed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}

        {status && !status.enabled && (
          <GroupedListRow
            title={t('notEnabled')}
            subtitle={status.reason === 'not_configured' ? t('reasonNotConfigured') : t('reasonFlagOff')}
            className="[&_.truncate]:whitespace-normal"
          />
        )}

        {status?.enabled && (
          <>
            {accounts.length === 0 && <GroupedListRow title={<span className="text-muted-foreground">{t('noAccounts')}</span>} />}
            {accounts.map((account) => (
              <AccountRow key={account.id} account={account} selected={account.id === shown?.id} onSelect={() => setShownId(account.id)} canEdit={canEdit} busy={busy}
                onReconnect={() => connect(reconnectMethod(enabled!, account))} onDisconnect={disconnect} onCheck={checkNow}
                onConnectPage={enabled!.unifiedAvailable && enabled!.unifiedPageAvailable ? () => connect('unified_page') : undefined} />
            ))}
            {canEdit && showCommentsSwitch && (
              <SettingsSwitchRow
                title={t('includeComments')}
                description={t('includeCommentsHelp')}
                control={<Switch checked={withComments} onCheckedChange={(v: boolean) => setWithComments(v)} disabled={!!busy} aria-label={t('includeComments')} />}
              />
            )}
          </>
        )}
      </SettingsGroup>
      {shown && <InstagramSummaryCard account={shown} canEdit={canEdit} busy={busy} onCheck={checkNow} />}
      {enabled && canEdit && options.length > 1 && (
        <InstagramConnectChooser
          open={choosing}
          onOpenChange={setChoosing}
          unifiedAvailable={enabled.unifiedAvailable}
          unifiedPageAvailable={enabled.unifiedPageAvailable}
          instagramLoginAvailable={enabled.instagramLoginAvailable}
          busy={busy === 'connect:page' ? 'unified_page' : busy === 'connect' ? 'unified' : null}
          onChoose={(method) => void connect(method)}
        />
      )}
      {enabled?.unifiedAvailable && canEdit && searchParams.get('instagram_unified') === 'select' && (
        // More than one Instagram account was shared through Unified Login: choose which to connect.
        <InstagramUnifiedPicker onConnected={() => void load()} multi={enabled.multiConnectEnabled === true} />
      )}
      {status?.enabled && status.pageLoginAvailable && (
        // The Facebook Page login is its own group under the accounts.
        <InstagramPageLogin canEdit={canEdit} onConnected={() => void load()} />
      )}
    </div>
  );
}

export function AccountRow({ account, selected, onSelect, canEdit, busy, onReconnect, onDisconnect, onCheck, onConnectPage }: {
  account: InstagramAccountView;
  /** The page's summary card shows this account. */
  selected: boolean;
  onSelect: () => void;
  canEdit: boolean;
  busy: string | null;
  onReconnect: () => Promise<void>;
  onDisconnect: (account: InstagramAccountView) => Promise<void>;
  onCheck: (account: InstagramAccountView) => Promise<void>;
  /** Set when this deployment offers the Page configuration: the no-Page check's action. */
  onConnectPage?: () => Promise<void>;
}) {
  const t = useTranslations('Settings.instagram');
  const tNumbers = useTranslations('whatsappNumbers.settings');
  const { formatWith } = useWorkspaceTime();
  const handle = accountHandle(account);
  const disconnected = account.status === 'disconnected';
  const featureGap = account.missingScopes.dm.length
    ? { feature: t('features.dm'), scopes: account.missingScopes.dm.join(', ') }
    : null;

  const statusText = account.status === 'active' ? t('statusActive')
    : disconnected ? t('statusDisconnected')
    : account.status === 'token_invalid' ? t('badgeReconnect') : t('badgePermission');

  return (
    <div
      data-testid="instagram-account-row"
      className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center gap-3 px-4 py-3', selected && 'bg-primary/5')}
    >
      {/* On a phone the lines under the name take the whole row, below the buttons, not a narrow column beside them. */}
      <div className="min-w-0 flex-1 space-y-1 max-sm:contents max-sm:[&>*:first-child]:flex-1 max-sm:[&>*:not(:first-child)]:order-last max-sm:[&>*:not(:first-child)]:basis-full">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-foreground min-w-0 truncate text-sm font-medium" title={handle}>{handle}</span>
          <span className={cn('rounded-full border px-2 py-0.5 text-xs', account.status === 'active'
            ? 'border-emerald-500/20 text-emerald-700 dark:text-emerald-400'
            : 'border-red-500/20 text-red-700 dark:text-red-400')}>
            {statusText}
          </span>
        </div>
        {/* Only what needs attention; the account's facts are in its summary card. */}
        {account.status === 'token_invalid' && <p className="text-destructive text-xs">{t('statusTokenInvalid')}</p>}
        {account.sendsPausedUntil && (
          <p className="text-destructive text-xs">{t(account.sendsPausedReason === 'blocked' ? 'sendsBlocked' : 'sendsLimited',
            { date: formatWith(account.sendsPausedUntil, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>
        )}
        {account.publicReplyRefusedAt && (
          <p className="text-destructive text-xs">{t('publicReplyRefused', { date: formatWith(account.publicReplyRefusedAt, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>
        )}
        {account.status === 'permission_missing' && featureGap && (
          <p className="text-destructive text-xs">{t('statusPermissionMissing', featureGap)}</p>
        )}
        {disconnected && <p className="text-muted-foreground text-xs">{t('disconnectedHelp')}</p>}
        {needsPageCheck(account) && (
          <div data-testid="instagram-page-check" className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
            <span>{onConnectPage ? t('pageCheck') : t('pageCheckMessages')}</span>
            {canEdit && onConnectPage && (
              <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void onConnectPage()} disabled={!!busy}>
                {busy === 'connect:page' && <Loader2 className="size-3.5 animate-spin" />}
                {t('reconnectWithPage')}
              </Button>
            )}
          </div>
        )}
        {/* Access renews by itself; its expiry shows only once it is close. */}
        {showsExpiry(account) && account.accessExpiresAt && (
          <p className="text-destructive text-xs">{t('accessExpires', { date: formatWith(account.accessExpiresAt, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>
        )}
      </div>
      {/* View is the row's one action, like a WhatsApp number; Reconnect joins it only when needed. */}
      <div className="flex flex-wrap items-center gap-1">
        {busy?.endsWith(`:${account.id}`) && <Loader2 className="text-muted-foreground size-4 animate-spin" />}
        {canEdit && account.status !== 'active' && (
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void onReconnect()} disabled={!!busy}>
            {disconnected ? t('connect') : t('reconnect')}
          </Button>
        )}
        <Button type="button" variant={selected ? 'secondary' : 'ghost'} size="sm" onClick={onSelect} aria-pressed={selected}>
          {selected && <Check className="size-4" aria-hidden />}
          {selected ? tNumbers('selected') : tNumbers('select')}
        </Button>
        {canEdit && (
          <SettingsMoreMenu actions={[
            { label: t('checkNow'), icon: RefreshCw, hidden: disconnected, disabled: !!busy, onSelect: () => void onCheck(account) },
            { label: t('disconnect'), icon: Unplug, destructive: true, hidden: disconnected, disabled: !!busy, onSelect: () => void onDisconnect(account) },
          ]} />
        )}
      </div>
    </div>
  );
}

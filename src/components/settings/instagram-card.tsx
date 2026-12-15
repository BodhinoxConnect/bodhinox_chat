'use client';

/**
 * Settings > Instagram (Phase 11, design section 4). Owner: T2.
 *
 * While Instagram is off on this deployment the card only says so, with the
 * reason, and nothing here contacts Instagram. When it is on, each connected
 * account shows its status with the matching action (connected, access
 * expired -> Reconnect, permission missing -> names the feature and scopes,
 * disconnected -> Connect), when a message last arrived, when access expires,
 * whether comment replies are available, how many unsupported events arrived,
 * and (admins, comments granted) a link to the account's comment-reply rules,
 * which live at Instagram › Comments since Stage 1. Members see everything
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
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Loader2, RefreshCw, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { InstagramConnectChooser, chooserOptions } from '@/components/settings/instagram-connect-chooser';
import { InstagramPageLogin } from '@/components/settings/instagram-page-login';
import { InstagramUnifiedPicker } from '@/components/settings/instagram-unified-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import { channelPath } from '@/lib/channels/routes';
import type { InstagramAccountView } from '@/lib/instagram/connection';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { cn } from '@/lib/utils';
import { useLimitUsage } from '@/lib/billing/client';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSwitchRow } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { ChannelEnableRow, useChannelEnabled } from './channel-enable-row';

type Status =
  | { enabled: false; reason: 'flag_off' | 'not_configured'; accounts: [] }
  | {
    enabled: true; appId: string; humanAgentEnabled: boolean; pageLoginAvailable?: boolean; accounts: InstagramAccountView[];
    instagramLoginAvailable?: boolean; unifiedAvailable?: boolean; unifiedPageAvailable?: boolean;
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
    <div className="space-y-6">
      <SettingsPanelHead
        title={t('title')}
        icon={<ChannelGlyph channel="instagram" className="size-8" />}
        description={t('description')}
        className="mb-0"
      />
      <ChannelEnableRow channel="instagram" />
      {/* Instagram off for this workspace: only the switch above, nothing is loaded. */}
      {enabled === null ? <PageLoading rows={2} /> : enabled ? <InstagramCardBody /> : null}
    </div>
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
              <AccountRow key={account.id} account={account} canEdit={canEdit} busy={busy}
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
        <InstagramUnifiedPicker onConnected={() => void load()} />
      )}
      {status?.enabled && status.pageLoginAvailable && (
        // The Facebook Page login is its own group under the accounts.
        <InstagramPageLogin canEdit={canEdit} onConnected={() => void load()} />
      )}
    </div>
  );
}

export function AccountRow({ account, canEdit, busy, onReconnect, onDisconnect, onCheck, onConnectPage }: {
  account: InstagramAccountView;
  canEdit: boolean;
  busy: string | null;
  onReconnect: () => Promise<void>;
  onDisconnect: (account: InstagramAccountView) => Promise<void>;
  onCheck: (account: InstagramAccountView) => Promise<void>;
  /** Set when this deployment offers the Page configuration: the no-Page check's action. */
  onConnectPage?: () => Promise<void>;
}) {
  const t = useTranslations('Settings.instagram');
  const tChannels = useTranslations('Channels.settings');
  const { formatWith } = useWorkspaceTime();
  const handle = account.username ? `@${account.username}` : account.name ?? account.igUserId;
  const disconnected = account.status === 'disconnected';
  const commentsReady = !disconnected && account.missingScopes.comments.length === 0;
  const featureGap = account.missingScopes.dm.length
    ? { feature: t('features.dm'), scopes: account.missingScopes.dm.join(', ') }
    : null;
  const date = (iso: string) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'short' });

  const badge = account.status === 'active' ? <Badge variant="secondary">{t('statusActive')}</Badge>
    : account.status === 'disconnected' ? <Badge variant="outline">{t('statusDisconnected')}</Badge>
    : <Badge variant="destructive">{account.status === 'token_invalid' ? t('badgeReconnect') : t('badgePermission')}</Badge>;

  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, '@container')}>
    <div className="grid gap-x-6 gap-y-2 px-4 py-3 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,4fr)_minmax(0,3fr)] @2xl:px-6 @2xl:py-5">
      {/* Handle and badge on one line; a very long handle is cut, with the full one on hover. */}
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <span className="text-foreground min-w-0 truncate font-medium @2xl:text-base" title={handle}>{handle}</span>
        <span className="shrink-0">{badge}</span>
      </div>
        {canEdit && (
          // Right-aligned: Reconnect when needed, then the more menu (Check now, Disconnect).
          <div className="flex flex-wrap items-center gap-1 @2xl:col-start-3 @2xl:row-start-1 @2xl:justify-end">
            {busy === `health:${account.id}` && <Loader2 className="text-muted-foreground size-3.5 animate-spin" />}
            {(account.status === 'token_invalid' || account.status === 'permission_missing' || disconnected) && (
              <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void onReconnect()} disabled={!!busy}>
                {disconnected ? t('connect') : t('reconnect')}
              </Button>
            )}
            <SettingsMoreMenu actions={[
              { label: t('checkNow'), icon: RefreshCw, hidden: disconnected, disabled: !!busy, onSelect: () => void onCheck(account) },
              { label: t('disconnect'), icon: Unplug, destructive: true, hidden: disconnected, disabled: !!busy, onSelect: () => void onDisconnect(account) },
            ]} />
          </div>
        )}

      <ul className="text-muted-foreground space-y-1 text-sm @2xl:col-start-2 @2xl:row-start-1">
        {account.status === 'token_invalid' && <li className="text-destructive">{t('statusTokenInvalid')}</li>}
        {account.status === 'permission_missing' && featureGap && (
          <li className="text-destructive">{t('statusPermissionMissing', featureGap)}</li>
        )}
        {disconnected && <li>{t('disconnectedHelp')}</li>}
        {!disconnected && (
          <li>
            {account.lastWebhookAt ? t('lastWebhook', { date: date(account.lastWebhookAt) })
              : account.status === 'active' ? t('testDm', { handle }) : t('neverReceived')}
          </li>
        )}
        {needsPageCheck(account) && (
          <li data-testid="instagram-page-check" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>{onConnectPage ? t('pageCheck') : t('pageCheckMessages')}</span>
            {canEdit && onConnectPage && (
              <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void onConnectPage()} disabled={!!busy}>
                {busy === 'connect:page' && <Loader2 className="size-3.5 animate-spin" />}
                {t('reconnectWithPage')}
              </Button>
            )}
          </li>
        )}
        {/* Access renews by itself; its expiry shows only once it is close. */}
        {showsExpiry(account) && account.accessExpiresAt && <li className="text-destructive">{t('accessExpires', { date: date(account.accessExpiresAt) })}</li>}
        {!disconnected && (
          <li>
            {commentsReady ? t('commentsAvailable') : t('commentsNotEnabled')}
            {canEdit && commentsReady && (
              <>
                {' · '}
                <Link href={channelPath('instagram', 'comments')} className="text-primary -my-1 inline-flex min-h-6 items-center font-medium underline-offset-2 hover:underline">
                  {tChannels('manage')}
                </Link>
              </>
            )}
          </li>
        )}
        {account.unsupportedEventCount > 0 && <li>{t('unsupportedEvents', { count: account.unsupportedEventCount })}</li>}
      </ul>
    </div>
    </div>
  );
}

'use client';
import { authFetch } from '@/lib/auth/client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  XCircle,
  Loader2,
  Zap,
  AlertTriangle,
  RotateCcw,
  Store,
} from 'lucide-react';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';
import { IceBreakersCard } from './ice-breakers-card';
import { FormsEncryptionCard } from './forms-encryption-card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';
import { NumbersList } from './numbers/numbers-list';
import type { EmbeddedSignupConnected } from './numbers/embedded-signup-button';
import { WhatsAppConnectChooser } from './numbers/whatsapp-connect-chooser';
import { BusinessProfileDialog } from './numbers/business-profile-dialog';
import { GreenTickChecklist } from './numbers/green-tick-checklist';
import { numberLabel, useWhatsAppNumbers } from './numbers/use-whatsapp-numbers';

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';
// 'number_disconnected': an admin disconnected this number; it needs reconnecting, not fixing.
type ResetReason = 'token_corrupted' | 'meta_api_error' | 'number_disconnected' | null;

// `meta` object the config route attaches to every failed Meta call
// (issue #505): what a user quotes to Meta support.
type MetaErrorMeta = {
  code: number | null;
  subcode: number | null;
  fbtrace_id: string | null;
  step: string;
  field?: string | null;
  message?: string | null;
};
type WabaSubscription = {
  checked: boolean;
  subscribed: boolean | null;
  app_id_match: boolean | null;
  error?: string;
};

/** What a failed health check (GET /api/whatsapp/config) asks the user to do. */
function healthResetReason(payload: { needs_reset?: boolean; reason?: string }): ResetReason {
  if (payload.needs_reset) return 'token_corrupted';
  if (payload.reason === 'disconnected') return 'number_disconnected';
  if (payload.reason === 'meta_api_error') return 'meta_api_error';
  return null;
}

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const tn = useTranslations('whatsappNumbers');
  const { formatWith } = useWorkspaceTime();
  const confirm = useConfirm();
  const db = createClient();
  // A workspace can connect several numbers (whatsapp_config rows keyed by
  // account_id). The list at the top picks which one the page shows; numbers
  // are connected through Meta's Embedded Signup only (no pasted API keys).
  // Every read is keyed off `accountId` so all members see the same numbers.
  const {
    user,
    accountId,
    loading: authLoading,
    profileLoading,
    canEditSettings,
  } = useAuth();

  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [config, setConfig] = useState<WhatsAppConfigType | null>(null);
  const { numbers, reload: reloadNumbers } = useWhatsAppNumbers();
  const selectedNumber = config ? numbers.find((n) => n.id === config.id) ?? null : null;
  // The business profile dialog of the number the page is showing.
  const [profileOpen, setProfileOpen] = useState(false);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>('unknown');
  const [resetReason, setResetReason] = useState<ResetReason>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  // Structured details of the last failed Meta call (health check or
  // save) — rendered as small muted text under the actionable message.
  const [statusMeta, setStatusMeta] = useState<MetaErrorMeta | null>(null);
  const [wabaSubscription, setWabaSubscription] =
    useState<WabaSubscription | null>(null);
  // Guards against reloading the page state when the load effect below
  // re-runs for reasons unrelated to actually switching accounts —
  // e.g. the auth client's onAuthStateChange fires a token refresh (new
  // `user` object, profileLoading flips true/false) when the browser
  // tab regains focus. Without this, that churn calls fetchConfig()
  // again and flashes the page back to its loading state.
  const loadedAccountIdRef = useRef<string | null>(null);

  // Inbound-media mirror (issue #466). Unlike everything else on this
  // page it writes straight to the row (no token
  // re-entry just to flip a boolean) — RLS (migration 017) restricts whatsapp_config
  // UPDATE to admins, hence the canEditSettings gate below; without it
  // a viewer's toggle would match zero rows and appear to work.
  const [mirrorMedia, setMirrorMedia] = useState(true);
  const [savingMirror, setSavingMirror] = useState(false);

  // True once /register has succeeded on Meta's side (timestamp set
  // in the row). When false, the saved config is metadata-only and
  // Meta will silently drop every inbound event — that's the
  // multi-number bug that prompted this work.
  const isRegistered = Boolean(config?.registered_at);
  const lastRegistrationError = config?.last_registration_error ?? null;

  const [verifyingRegistration, setVerifyingRegistration] = useState(false);
  type RegistrationProbe = {
    live: boolean;
    checks: Record<string, boolean | null>;
    errors?: string[];
    last_registration_error?: string | null;
    registered_at?: string | null;
    subscribed_apps_at?: string | null;
  };
  const [registrationProbe, setRegistrationProbe] =
    useState<RegistrationProbe | null>(null);

  const fetchConfig = useCallback(
    async (acctId: string, wantedId: string | null) => {
      setLoading(true);
      try {
        // Load the workspace's numbers (token columns never reach the
        // browser) and edit the requested one, else the default, else the
        // oldest.
        const { data: rows, error } = await db
          .from('whatsapp_config')
          .select('*')
          .eq('account_id', acctId)
          .order('is_default', { ascending: false })
          .order('created_at', { ascending: true });

        if (error) {
          console.error('Failed to load config row:', error.code ?? 'unknown');
        }
        const list = (rows ?? []) as WhatsAppConfigType[];
        const data = list.find((row) => row.id === wantedId) ?? list[0] ?? null;

        if (data) {
          setConfig(data);
          // Undefined on a row read before migration 039 — treat that as
          // on, matching the webhook's own default.
          setMirrorMedia(data.mirror_inbound_media !== false);
        } else {
          setConfig(null);
          setMirrorMedia(true);
        }
        // Clear any stale probe result when reloading the row.
        setRegistrationProbe(null);

        // Then verify health via the API (decrypts token + pings Meta)
        if (data) {
          try {
            const res = await authFetch(
              `/api/whatsapp/config?id=${encodeURIComponent(data.id)}`,
              { method: 'GET' }
            );
            const payload = await res.json();

            if (payload.connected) {
              setConnectionStatus('connected');
              setResetReason(null);
              setStatusMessage('');
              setStatusMeta(null);
              setWabaSubscription(payload.waba_subscription ?? null);
            } else {
              setConnectionStatus('disconnected');
              setResetReason(healthResetReason(payload));
              setStatusMessage(payload.reason === 'disconnected' ? '' : payload.message || '');
              setStatusMeta(payload.meta ?? null);
              setWabaSubscription(null);
            }
          } catch (err) {
            console.error('Health check failed:', err);
            setConnectionStatus('disconnected');
          }
        } else {
          setConnectionStatus('disconnected');
          setResetReason(null);
          setStatusMessage('');
          setStatusMeta(null);
          setWabaSubscription(null);
        }
      } catch (err) {
        console.error('fetchConfig error:', err);
        toast.error(t('loadFailed'));
      } finally {
        setLoading(false);
      }
    },
    [db, t]
  );

  useEffect(() => {
    // Need both the auth session (`!authLoading`) AND the profile
    // (`!profileLoading`, which carries `accountId`). Without the
    // second guard, the effect would fire with `accountId === null`
    // for the first render window and bail without ever retrying
    // once the profile arrives.
    if (authLoading || profileLoading) return;
    if (!user?.id || !accountId) {
      loadedAccountIdRef.current = null;
      setLoading(false);
      return;
    }
    if (loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    fetchConfig(accountId, null);
  }, [authLoading, profileLoading, user?.id, accountId, fetchConfig]);

  // After Embedded Signup: reload the list and show the number just connected
  // (a revived number keeps its id, so its status panels must refetch too).
  async function handleConnected(number: EmbeddedSignupConnected) {
    await reloadNumbers();
    if (accountId) await fetchConfig(accountId, number.id);
  }

  async function handleNumbersChanged(change: { removedId?: string }) {
    await reloadNumbers();
    if (accountId && change.removedId && change.removedId === config?.id) {
      await fetchConfig(accountId, null);
    }
  }

  async function handleToggleMirrorMedia(next: boolean) {
    if (!config || !accountId || savingMirror) return;
    // Optimistic — the switch should feel instant; a failure rolls it
    // back rather than leaving the UI ahead of the row.
    const previous = mirrorMedia;
    setMirrorMedia(next);
    setSavingMirror(true);
    try {
      const { error } = await db.rpc('set_media_retention', {
        p_enabled: next,
      });
      if (error) throw new Error(error.message);
      setConfig({ ...config, mirror_inbound_media: next });
    } catch (error) {
      console.error('Failed to update media retention setting:', error);
      setMirrorMedia(previous);
      toast.error(t('mirrorInboundSaveFailed'));
    } finally {
      setSavingMirror(false);
    }
  }

  async function handleVerifyRegistration() {
    setVerifyingRegistration(true);
    setRegistrationProbe(null);
    try {
      const res = await authFetch(
        `/api/whatsapp/config/verify-registration${config ? `?id=${encodeURIComponent(config.id)}` : ''}`,
        { method: 'GET' }
      );
      const data = (await res.json()) as RegistrationProbe;
      setRegistrationProbe(data);
      if (data.live) {
        toast.success(t('fullyWired'));
      } else {
        toast.error(t('notFullyRegistered'), { duration: 8000 });
      }
      if (accountId) await fetchConfig(accountId, config?.id ?? null);
    } catch (err) {
      console.error('verify-registration failed:', err);
      toast.error(t('verifyEndpointUnreachable'));
    } finally {
      setVerifyingRegistration(false);
    }
  }

  async function handleReset() {
    if (!config) return;
    // The same soft disconnect as the numbers list, so the same warning:
    // the token is removed, campaigns are held and live flows go to draft.
    if (
      !(await confirm({
        title: tn('settings.disconnectConfirmHold', {
          name: numberLabel(selectedNumber ?? { display_name: null, phone_number_id: config.phone_number_id }, tn),
          isDefault: String(selectedNumber?.is_default ?? false),
        }),
        confirmLabel: tn('settings.disconnect'),
        destructive: true,
      }))
    ) {
      return;
    }

    try {
      setResetting(true);
      const res = await authFetch(
        `/api/whatsapp/config?id=${encodeURIComponent(config.id)}`,
        { method: 'DELETE' }
      );
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || t('resetFailed'));
        return;
      }

      // The server says what changed: new default, flows drafted, campaigns held.
      if (typeof data.message === 'string' && data.message) {
        toast.success(data.message, { duration: 10_000 });
      } else {
        toast.success(t('resetDone'));
      }
      await reloadNumbers();
      if (accountId) {
        await fetchConfig(accountId, null);
        return;
      }
      setConfig(null);
      setConnectionStatus('disconnected');
      setResetReason(null);
      setStatusMessage('');
      setStatusMeta(null);
      setWabaSubscription(null);
    } catch (err) {
      console.error('Reset error:', err);
      toast.error(t('resetFailed'));
    } finally {
      setResetting(false);
    }
  }

  if (loading) {
    return (
      <section className="animate-in fade-in-50 duration-200">
        <SettingsPanelHead title={t('title')} icon={<ChannelGlyph channel="whatsapp" className="size-8" />} description={t('description')} />
        <PageLoading rows={4} />
      </section>
    );
  }

  const showResetBanner = resetReason === 'token_corrupted';
  // An admin disconnected this number: a reconnect hint, not an error.
  const numberDisconnected = resetReason === 'number_disconnected' || Boolean(selectedNumber?.removed);

  // Step + code + trace id in small muted text, so a user can quote
  // them to Meta support (issue #505). The step names are wire values
  // from the route, shown verbatim.
  const renderMetaDetails = (meta: MetaErrorMeta) => (
    <div className="text-muted-foreground mt-2 space-y-0.5 text-xs leading-relaxed break-all">
      <p>
        {t('metaErrorStep')}: <code>{meta.step}</code>
        {meta.code !== null && meta.code !== undefined && (
          <>
            {' · '}
            {t('metaErrorCode')}:{' '}
            <code>
              {meta.code}
              {meta.subcode !== null && meta.subcode !== undefined
                ? `/${meta.subcode}`
                : ''}
            </code>
          </>
        )}
        {meta.fbtrace_id && (
          <>
            {' · '}
            {t('metaErrorTrace')}: <code>{meta.fbtrace_id}</code>
          </>
        )}
      </p>
      {meta.message && (
        <p>
          {t('metaErrorMessage')}: {meta.message}
        </p>
      )}
      <p>{t('metaErrorDetailsHint')}</p>
    </div>
  );

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t('title')}
        icon={<ChannelGlyph channel="whatsapp" className="size-8" />}
        description={t('description')}
        action={canEditSettings ? <WhatsAppConnectChooser onConnected={handleConnected} /> : undefined}
      />
      <div className="space-y-6">
        {/* Every connected number; picks which one the page shows below. */}
        <NumbersList
          numbers={numbers}
          selectedId={config?.id ?? null}
          canEdit={canEditSettings}
          onSelect={(id) => {
            if (accountId) void fetchConfig(accountId, id);
          }}
          onChanged={handleNumbersChanged}
        />

        {/* Corrupted-token reset banner */}
        {showResetBanner && (
          <Alert className="border-amber-500/30 bg-amber-500/10">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber-500" />
              <div className="flex-1">
                <AlertTitle className="mb-1 text-amber-800 dark:text-amber-200">
                  {t('tokenCorrupted')}
                </AlertTitle>
                <AlertDescription className="text-sm text-amber-800/90 dark:text-amber-100/80">
                  {statusMessage}
                </AlertDescription>
                <Button
                  onClick={handleReset}
                  disabled={resetting}
                  size="sm"
                  className="mt-3 bg-amber-600 text-white hover:bg-amber-700"
                >
                  {resetting ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      {t('resetting')}
                    </>
                  ) : (
                    <>
                      <RotateCcw className="size-4" />
                      {t('resetConfig')}
                    </>
                  )}
                </Button>
              </div>
            </div>
          </Alert>
        )}

        {/* Connection Status */}
        {config && (
          <Alert className="bg-card border-border">
            <div className="flex items-center gap-2">
              {connectionStatus === 'connected' ? (
                <CheckCircle2 className="text-primary size-4" />
              ) : numberDisconnected ? (
                <AlertTriangle className="size-4 text-amber-500" />
              ) : (
                <XCircle className="size-4 text-red-500" />
              )}
              <AlertTitle className="text-foreground mb-0">
                {connectionStatus === 'connected'
                  ? t('credentialsValid')
                  : numberDisconnected
                    ? t('numberDisconnectedTitle')
                    : t('notConnected')}
              </AlertTitle>
            </div>
            <AlertDescription className="text-muted-foreground">
              {connectionStatus === 'connected'
                ? t('connectedDesc')
                : numberDisconnected
                  ? t('numberDisconnectedHint')
                  : statusMessage || t('notConnectedDesc')}
            </AlertDescription>
            {connectionStatus === 'connected' && wabaSubscription?.checked && (
              <p
                className={
                  'mt-1 text-xs ' +
                  (wabaSubscription.subscribed === false
                    ? 'text-amber-800 dark:text-amber-300'
                    : 'text-muted-foreground')
                }
              >
                {wabaSubscription.subscribed === false
                  ? t('wabaNotSubscribed')
                  : wabaSubscription.subscribed === true
                    ? t('wabaSubscribed')
                    : wabaSubscription.error}
              </p>
            )}
            {connectionStatus !== 'connected' &&
              statusMeta &&
              renderMetaDetails(statusMeta)}
          </Alert>
        )}

        {/* Registration Status — the "is it actually live?" check.
          Credentials being valid is necessary but not sufficient;
          without a successful /register call the number won't
          receive inbound events. Surface this dimension separately
          so users don't trust a misleading green banner. */}
        {config && (
          <Alert
            className={
              isRegistered
                ? 'border-emerald-500/30 bg-emerald-500/10'
                : 'border-amber-500/30 bg-amber-500/10'
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {isRegistered ? (
                  <CheckCircle2 className="size-4 text-emerald-400" />
                ) : (
                  <AlertTriangle className="size-4 text-amber-500" />
                )}
                <AlertTitle
                  className={
                    'mb-0 ' +
                    (isRegistered ? 'text-emerald-800 dark:text-emerald-200' : 'text-amber-800 dark:text-amber-200')
                  }
                >
                  {isRegistered ? t('registered') : t('notRegistered')}
                </AlertTitle>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={handleVerifyRegistration}
                disabled={verifyingRegistration}
                className="border-border text-foreground hover:bg-muted h-7 bg-transparent"
              >
                {verifyingRegistration ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Zap className="size-3.5" />
                )}
                {t('verifyWithMeta')}
              </Button>
            </div>
            <AlertDescription className="text-foreground/80 mt-2 text-xs leading-relaxed">
              {isRegistered ? (
                <span
                  dangerouslySetInnerHTML={{
                    __html: t('subscribedSince', {
                      date: config.registered_at
                        ? formatWith(config.registered_at, { dateStyle: 'medium', timeStyle: 'short' })
                        : t('unknownDate'),
                    }),
                  }}
                />
              ) : lastRegistrationError ? (
                <>
                  {t('lastAttemptFailed')}
                  <span className="text-red-700 dark:text-red-300">
                    &quot;{lastRegistrationError}&quot;
                  </span>
                  . {t('retryHint')}
                </>
              ) : (
                <>{t('noRegistrationHint')}</>
              )}
            </AlertDescription>

            {registrationProbe && (
              <div className="border-border bg-card/60 mt-3 space-y-1.5 rounded border px-3 py-2 text-xs">
                <p className="text-foreground font-medium">
                  {t('diagnosticLastRun')}
                  <span
                    className={
                      registrationProbe.live
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-amber-500'
                    }
                  >
                    {registrationProbe.live ? t('live') : t('notLive')}
                  </span>
                </p>
                <ul className="text-muted-foreground space-y-0.5">
                  {Object.entries(registrationProbe.checks).map(([k, v]) => (
                    <li key={k} className="flex items-center gap-1.5">
                      {v === true ? (
                        <CheckCircle2 className="size-3 shrink-0 text-emerald-400" />
                      ) : v === false ? (
                        <XCircle className="size-3 shrink-0 text-red-400" />
                      ) : (
                        <span className="border-border size-3 shrink-0 rounded-full border" />
                      )}
                      <code className="text-muted-foreground">{k}</code>
                    </li>
                  ))}
                </ul>
                {(registrationProbe.errors ?? []).length > 0 && (
                  <ul className="space-y-0.5 pt-1 text-red-700 dark:text-red-300">
                    {registrationProbe.errors?.map((e, i) => (
                      <li key={i}>• {e}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Alert>
        )}

        {/* The business profile of the number the page is showing (Meta's copy).
            Hidden for a removed number: it has no token, so the route answers 409. */}
        {config && selectedNumber && !selectedNumber.removed && (
          <SettingsGroup title={t('businessProfileTitle')}>
            <GroupedListRow
              leading={<Store className="size-4 text-muted-foreground" />}
              title={canEditSettings ? t('businessProfileEdit') : t('businessProfileView')}
              subtitle={t('businessProfileDesc', { name: numberLabel(selectedNumber, tn) })}
              chevron
              onClick={() => setProfileOpen(true)}
            />
            <BusinessProfileDialog
              key={selectedNumber.id}
              numberId={selectedNumber.id}
              numberLabel={numberLabel(selectedNumber, tn)}
              open={profileOpen}
              onOpenChange={setProfileOpen}
              canEdit={canEditSettings}
            />
          </SettingsGroup>
        )}

        {/* Both are per number; they start on the number the page is showing. */}
        {config && <IceBreakersCard key={config.id} numberId={config.id} canEdit={canEditSettings} />}

        {config && <FormsEncryptionCard key={config.id} numberId={config.id} canEdit={canEditSettings} />}

        {/* Attachment retention. Only meaningful once a number is
          connected, since it governs what the webhook does with
          inbound media. */}
        {config && (
          <SettingsGroup title={t('mediaTitle')} footer={t('mediaDesc')}>
            <SettingsSwitchRow
              title={t('mirrorInbound')}
              description={
                <>
                  {t('mirrorInboundDesc')}
                  {!mirrorMedia && (
                    <span className="mt-1 block text-amber-600 dark:text-amber-500">
                      {t('mirrorInboundOffWarning')}
                    </span>
                  )}
                </>
              }
              control={
                <Switch
                  checked={mirrorMedia}
                  onCheckedChange={handleToggleMirrorMedia}
                  disabled={savingMirror || !canEditSettings}
                  aria-label={t('mirrorInbound')}
                />
              }
            />
          </SettingsGroup>
        )}

        {/* Green tick guidance; the display-name step follows the shown number's name status. */}
        {config && <GreenTickChecklist nameStatus={selectedNumber?.name_status ?? null} />}
      </div>
    </section>
  );
}

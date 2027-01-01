'use client';
import { authFetch } from '@/lib/auth/client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import {
  CheckCircle2,
  XCircle,
  Loader2,
  AlertTriangle,
  RotateCcw,
} from 'lucide-react';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { atLeast } from '@/lib/auth/member-access';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { SettingsGroup, SettingsSwitchRow, SettingsLoading } from './settings-row';
import { IceBreakersCard } from './ice-breakers-card';
import { FormsEncryptionCard } from './forms-encryption-card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SettingsPanelHead } from './settings-panel-head';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { ChannelEnableRow, useChannelEnabled } from './channel-enable-row';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';
import { CallRecordingCard } from './numbers/call-recording-card';
import { NumbersList } from './numbers/numbers-list';
import { NumbersCsvButton } from './numbers/numbers-csv';
import { NumberSummaryCard } from './numbers/number-summary-card';
import { MetaErrorDetails, type MetaErrorMeta } from './numbers/meta-error-details';
import { TokenConnectForm, type MetaFailure, type WhatsAppHealth } from './numbers/token-connect-form';
import { ConsentKeywordsCard } from './consent-keywords-card';
import { SendGuardCard } from './send-guard-card';
import { ConsentPolicySection } from './consent-policy-section';
import { embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { SignupPinDialog, type EmbeddedSignupConnected } from './numbers/embedded-signup-button';
import { WhatsAppLinkCard } from './numbers/whatsapp-link-card';
import { FinishSetupChecklist, showsSetupChecklist } from './numbers/finish-setup-checklist';
import { ShopDomainCard } from '@/components/commerce/store-site/shop-domain-card';
import { TrackedLinksCard } from './numbers/tracked-links-card';
import { chatSourceTrackingUiEnabled } from '@/lib/chat-links/config';
import { WhatsAppConnectChooser } from './numbers/whatsapp-connect-chooser';
import { BusinessProfileDialog } from './numbers/business-profile-dialog';
import { GreenTickChecklist } from './numbers/green-tick-checklist';
import { numberLabel, useWhatsAppNumbers } from './numbers/use-whatsapp-numbers';

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';
// 'number_disconnected': an admin disconnected this number; it needs reconnecting, not fixing.
type ResetReason = 'token_corrupted' | 'meta_api_error' | 'number_disconnected' | null;

type WabaSubscription = NonNullable<WhatsAppHealth['waba_subscription']>;

/** What a failed health check (GET /api/whatsapp/config) asks the user to do. */
function healthResetReason(payload: { needs_reset?: boolean; reason?: string }): ResetReason {
  if (payload.needs_reset) return 'token_corrupted';
  if (payload.reason === 'disconnected') return 'number_disconnected';
  if (payload.reason === 'meta_api_error') return 'meta_api_error';
  return null;
}

/** The WhatsApp page's tabs, kept in the address as ?section= (Numbers, the first, leaves it out). */
const WHATSAPP_TABS = ['numbers', 'links', 'conversations', 'calls', 'advanced'] as const;
type WhatsAppTab = (typeof WHATSAPP_TABS)[number];

function useWhatsAppTab() {
  const searchParams = useSearchParams();
  const fromUrl = searchParams.get('section');
  // Local state switches at once; the address follows with replace, so Back leaves the page, not the tab.
  const [tab, setTabState] = useState<WhatsAppTab>(
    (WHATSAPP_TABS as readonly string[]).includes(fromUrl ?? '') ? (fromUrl as WhatsAppTab) : 'numbers',
  );
  const setTab = useCallback((next: WhatsAppTab) => {
    setTabState(next);
    const params = new URLSearchParams(window.location.search);
    if (next === 'numbers') params.delete('section');
    else params.set('section', next);
    window.history.replaceState(null, '', `/settings?${params.toString()}`);
  }, []);
  // A settings search result whose card sits on another tab opens that tab before it scrolls.
  useEffect(() => {
    const reveal = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const owner = document.getElementById(id)?.closest<HTMLElement>('[data-wa-tab]')?.dataset.waTab;
      if (owner) setTab(owner as WhatsAppTab);
    };
    window.addEventListener('settings:reveal', reveal);
    return () => window.removeEventListener('settings:reveal', reveal);
  }, [setTab]);
  return [tab, setTab] as const;
}

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const enabled = useChannelEnabled('whatsapp');
  // The two-step PIN is shown once. It lives here, above the loading and tab branches of the body,
  // because connecting a number reloads the body. It keeps its workspace: another tab can switch this page to another
  // one, which must not show it.
  const { accountId } = useAuth();
  const [pin, setPin] = useState<{ value: string; accountId: string | null } | null>(null);
  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t('title')}
        icon={<ChannelGlyph channel="whatsapp" className="size-8" />}
        description={t('description')}
      />
      <div className="space-y-6">
        <ChannelEnableRow channel="whatsapp" />
        {/* WhatsApp off for this workspace: only the switch above, no numbers are loaded. */}
        {enabled === null ? <SettingsLoading rows={4} /> : enabled ? <WhatsAppConfigBody onPin={(value) => setPin({ value, accountId })} /> : null}
      </div>
      <SignupPinDialog pin={pin && pin.accountId === accountId ? pin.value : null} onClose={() => setPin(null)} />
    </section>
  );
}

function WhatsAppConfigBody({ onPin }: { onPin: (pin: string) => void }) {
  const t = useTranslations('Settings.whatsapp');
  const tn = useTranslations('whatsappNumbers');
  // v3.2-a: cards of this page that save in another area follow that area.
  const { limited, roleFor } = useAreaAccess();
  const confirm = useConfirm();
  const [tab, setTab] = useWhatsAppTab();
  const { formatWith } = useWorkspaceTime();
  const db = createClient();
  // A workspace can connect several numbers (whatsapp_config rows keyed by
  // account_id). The list at the top picks which one the page shows.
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
  const { numbers, reload: reloadNumbers, manualConnect, moveGuide } = useWhatsAppNumbers();
  // On a narrow screen the tab bar scrolls sideways: keep the open tab in view.
  useEffect(() => {
    const list = document.querySelector<HTMLElement>('[data-wa-tabs]');
    const active = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !active) return;
    const l = list.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    list.scrollTo({ left: list.scrollLeft + a.left - l.left - (l.width - a.width) / 2 });
  }, [tab, loading, config, numbers.length]);
  const selectedNumber = config ? numbers.find((n) => n.id === config.id) ?? null : null;
  // True while another number is being connected with an access token.
  const [adding, setAdding] = useState(false);
  // Once Embedded Signup is configured, "Connect with Facebook" is how numbers connect. The
  // access-token form stays for numbers connected by token, for owners and platform admins
  // (manualConnect, through the chooser's Advanced option) and while adding a number that way.
  const signupConfigured = embeddedSignupPublicConfig() !== null;
  const showTokenForm = !signupConfigured || adding
    || (config !== null && (selectedNumber?.onboarded_via !== 'embedded_signup' || manualConnect));
  const [saveFailure, setSaveFailure] = useState<MetaFailure | null>(null);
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

  /** Shows what the health check with Meta answered (null: it could not be reached). */
  const applyHealth = useCallback((health: WhatsAppHealth | null) => {
    if (!health) {
      setConnectionStatus('disconnected');
    } else if (health.connected) {
      setConnectionStatus('connected');
      setResetReason(null);
      setStatusMessage('');
      setStatusMeta(null);
      setWabaSubscription(health.waba_subscription ?? null);
    } else {
      setConnectionStatus('disconnected');
      setResetReason(healthResetReason(health));
      setStatusMessage(health.reason === 'disconnected' ? '' : health.message || '');
      setStatusMeta(health.meta ?? null);
      setWabaSubscription(null);
    }
  }, []);

  const fetchConfig = useCallback(
    async (acctId: string, wantedId: string | null) => {
      setLoading(true);
      setAdding(false);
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
            applyHealth(await res.json());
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
    [db, t, applyHealth]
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

  // The access-token form saved a number.
  async function handleTokenSaved(id: string | null) {
    await reloadNumbers();
    if (accountId) await fetchConfig(accountId, id);
  }

  // Empty form to connect another number with a token; the list stays as it is.
  function startAdding() {
    setAdding(true);
    setSaveFailure(null);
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

  if (loading) return <SettingsLoading rows={4} />;

  const showResetBanner = resetReason === 'token_corrupted';
  // An admin disconnected this number: a reconnect hint, not an error.
  const numberDisconnected = resetReason === 'number_disconnected' || Boolean(selectedNumber?.removed);
  // The number itself is connected but the page's check with Meta failed: a warning, not "not connected".
  const checkFailed = connectionStatus !== 'connected' && !numberDisconnected && selectedNumber?.status === 'connected';
  // The number's own row offers "Reconnect with Facebook" where that is set up; otherwise the banner explains it.
  const needsReconnect = checkFailed && Boolean(selectedNumber?.needs_reconnect);
  const rowReconnects = needsReconnect && canEditSettings && embeddedSignupPublicConfig() !== null;
  // The page's header button: once a number exists it reads "Add number".
  const addAction = tn('chooser.addNumber');

  // One short line under Registration; the long hint, Meta's error and the last check's results fold
  // under Details in the summary card. "Verify with Meta" is offered in both states.
  const registrationNote = isRegistered
    ? t('subscribedSince', { date: config?.registered_at ? formatWith(config.registered_at, { dateStyle: 'medium', timeStyle: 'short' }) : t('unknownDate') })
    : lastRegistrationError ? t('lastAttemptFailedNote') : t('notRegisteredNote');
  const registrationDetails = isRegistered && !registrationProbe ? null : (
    <div className="space-y-2 text-xs leading-relaxed">
      {!isRegistered && <p className="text-muted-foreground">
        {lastRegistrationError ? (
          <>
            {t('lastAttemptFailed')}
            <span className="text-red-700 dark:text-red-300">&quot;{lastRegistrationError}&quot;</span>
            . {t('retryHint')}
          </>
        ) : (
          t('noRegistrationHint', { action: addAction })
        )}
      </p>}
      {registrationProbe && (
        <div className="border-border bg-card/60 space-y-1.5 rounded border px-3 py-2">
          <p className="text-foreground font-medium">
            {t('diagnosticLastRun')}
            <span className={registrationProbe.live ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>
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
    </div>
  );

  // No tabs before a number is connected: only the list, its Add number button and the token form where it applies.
  const showTabs = !adding && (Boolean(config) || numbers.length > 0);
  // Tracked links are for admins, and only when tracking is switched on; without them the tab would be empty.
  const showLinksTab = numbers.length > 0 && canEditSettings && (!limited || atLeast(roleFor('chats'), 'admin')) && chatSourceTrackingUiEnabled();
  const tokenForm = showTokenForm ? (
    <TokenConnectForm
      key={adding ? 'new' : config?.id ?? 'new'}
      config={adding ? null : config}
      editingName={selectedNumber && numbers.length > 1 ? numberLabel(selectedNumber, tn) : undefined}
      onSaveFailure={setSaveFailure}
      onSaved={handleTokenSaved}
      onTested={applyHealth}
      onCancel={adding && (numbers.length > 0 || signupConfigured) ? () => { setAdding(false); setSaveFailure(null); } : undefined}
    />
  ) : null;
  // The list of numbers heads the Numbers tab, or stands alone before any number is connected.
  const numbersList = (
    <NumbersList
      numbers={numbers}
      selectedId={config?.id ?? null}
      explainedId={needsReconnect && !rowReconnects ? config?.id : undefined}
      canEdit={canEditSettings}
      onSelect={(id) => {
        if (accountId) void fetchConfig(accountId, id);
      }}
      onChanged={handleNumbersChanged}
      onPin={onPin}
      action={
        // The header does not let its action shrink, so on a phone the buttons wrap within the card's width.
        <div className="flex max-w-[calc(100vw-3.5rem)] flex-wrap items-center justify-end gap-2">
          <NumbersCsvButton numbers={numbers} />
          {canEditSettings && <WhatsAppConnectChooser onConnected={handleConnected} onPin={onPin} onAddManually={startAdding} manualAllowed={manualConnect} moveGuide={moveGuide} label={numbers.length > 0 ? tn('chooser.addNumber') : undefined} />}
        </div>
      }
    />
  );

  return (
      <div className="space-y-6">
        {/* Problems show above the tabs, so they are seen whichever tab is open. */}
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

        {/* The last save with an access token failed: why, which field, and what to quote to Meta */}
        {saveFailure && (
          <Alert className="border-red-500/30 bg-red-500/10">
            <div className="flex items-start gap-3">
              <XCircle className="mt-0.5 size-5 shrink-0 text-red-400" />
              <div className="min-w-0 flex-1">
                <AlertTitle className="mb-1 text-red-800 dark:text-red-200">{t('lastSaveFailed')}</AlertTitle>
                <AlertDescription className="text-sm text-red-800/90 dark:text-red-100/80">{saveFailure.message}</AlertDescription>
                {saveFailure.meta && <MetaErrorDetails meta={saveFailure.meta} />}
              </div>
            </div>
          </Alert>
        )}

        {/* Something else to fix on the shown number: one short line; Meta's own words and ids fold under Details. */}
        {config && !showResetBanner && (connectionStatus !== 'connected' || wabaSubscription?.subscribed === false) && (
          <Alert className={numberDisconnected || checkFailed || connectionStatus === 'connected' ? 'border-amber-500/30 bg-amber-500/10' : 'border-red-500/30 bg-red-500/5'}>
            <div className="flex items-center gap-2">
              {connectionStatus !== 'connected' && !numberDisconnected && !checkFailed ? (
                <XCircle className="size-4 text-red-500" />
              ) : (
                <AlertTriangle className="size-4 text-amber-500" />
              )}
              <AlertTitle className="text-foreground mb-0">
                {connectionStatus === 'connected'
                  ? t('wabaNotSubscribed', { action: addAction })
                  : numberDisconnected
                    ? t('numberDisconnectedTitle')
                    : checkFailed
                      ? t('connectionCheckFailed')
                      : t('notConnected')}
              </AlertTitle>
            </div>
            {connectionStatus !== 'connected' && !rowReconnects && (
              <AlertDescription className="text-muted-foreground">
                {needsReconnect ? tn('settings.reconnectHint') : t(numberDisconnected ? 'numberDisconnectedHint' : 'notConnectedDesc', { action: addAction })}
              </AlertDescription>
            )}
            {connectionStatus !== 'connected' && (statusMessage || statusMeta) && (
              <details className="mt-2 text-sm">
                <summary className="text-muted-foreground hover:text-foreground cursor-pointer">{tn('summary.details')}</summary>
                {statusMessage && <p className="text-muted-foreground mt-2 text-xs leading-relaxed">{statusMessage}</p>}
                {statusMeta && <MetaErrorDetails meta={statusMeta} />}
              </details>
            )}
          </Alert>
        )}

        {/* Numbers connected through Embedded Signup: what is left before they can send. */}
        {numbers.filter(showsSetupChecklist).map((n) => (
          <FinishSetupChecklist key={n.id} number={n} canEdit={canEditSettings} onChanged={reloadNumbers} />
        ))}

        {showTabs ? (
          <Tabs value={tab === 'links' && !showLinksTab ? 'numbers' : tab} onValueChange={(v) => setTab(v as WhatsAppTab)} className="gap-6">
            <TabsList data-wa-tabs aria-label={t('tabs.label')} className="no-scrollbar max-w-full justify-start overflow-x-auto overflow-y-hidden">
              {WHATSAPP_TABS.filter((id) => id !== 'links' || showLinksTab).map((id) => (
                <TabsTrigger key={id} value={id} className="px-3">
                  {t(`tabs.${id}`)}
                </TabsTrigger>
              ))}
            </TabsList>
            {/* Every tab stays mounted: a switch keeps unsaved edits in its forms. */}
            <TabsContent value="numbers" keepMounted data-wa-tab="numbers" className="space-y-6">
              {numbersList}
              {/* The shown number at a glance (ManyChat's account card). */}
              {config && selectedNumber && (
                <NumberSummaryCard
                  number={selectedNumber}
                  registered={isRegistered}
                  verifying={verifyingRegistration}
                  onVerify={handleVerifyRegistration}
                  registrationNote={registrationNote}
                  registrationDetails={registrationDetails}
                />
              )}

              {/* The business profile of the number the page is showing (Meta's copy).
                  Hidden for a removed number: it has no token, so the route answers 409. */}
              {config && selectedNumber && !selectedNumber.removed && (
                <SettingsGroup>
                  <GroupedListRow title={t('businessProfileTitle')} subtitle={t('businessProfileDesc', { name: numberLabel(selectedNumber, tn) })}
                    trailing={canEditSettings ? undefined : t('businessProfileView')} chevron onClick={() => setProfileOpen(true)} />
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

              {/* Green tick guidance; the display-name step follows the shown number's name status. */}
              {/* A chat link, QR code and website button for a number (built in the browser). */}
              {numbers.length > 0 && <WhatsAppLinkCard numbers={numbers} />}

              {config && <GreenTickChecklist nameStatus={selectedNumber?.name_status ?? null} />}
            </TabsContent>
            <TabsContent value="links" keepMounted data-wa-tab="links" className="space-y-6">
              {/* v1.3-j: links and QR codes that say which one brought the customer. Admins only. */}
              {showLinksTab && <TrackedLinksCard numbers={numbers} />}
              {/* Backlog 87: the links' own address. Draws nothing while LINK_CUSTOM_DOMAIN_ENABLED is off. */}
              {showLinksTab && <ShopDomainCard canEdit purpose="links" />}
            </TabsContent>
            <TabsContent value="conversations" keepMounted data-wa-tab="conversations" className="space-y-6">
              {/* STOP / START words: who stops getting marketing and who comes back. */}
              {config && <AreaScope area="contacts"><ConsentKeywordsCard channel="whatsapp" className="" withPolicy={false} /></AreaScope>}
              {/* ie-a: quiet hours and the weekly marketing limit; renders nothing while SEND_GUARD_ENABLED is off. */}
              <AreaScope area="settings"><SendGuardCard className="" /></AreaScope>

              {/* Both are per number; they start on the number the page is showing. */}
              {config && <IceBreakersCard key={`ice-${config.id}`} numberId={config.id} canEdit={canEditSettings} />}

              {/* Attachment retention. Only meaningful once a number is
                connected, since it governs what the webhook does with
                inbound media. */}
              {config && (
                <SettingsGroup title={t('mediaTitle')}>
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
            </TabsContent>
            <TabsContent value="calls" keepMounted data-wa-tab="calls" className="space-y-6">
              {numbers.length > 0 && <AreaScope area="calls"><CallRecordingCard canEdit={limited ? atLeast(roleFor('calls'), 'admin') : canEditSettings} /></AreaScope>}
            </TabsContent>
            <TabsContent value="advanced" keepMounted data-wa-tab="advanced" className="space-y-6">
              {/* Who stops getting what after an opt-out, and the privacy wording label: rarely changed. */}
              {config && <AreaScope area="contacts"><ConsentPolicySection className="" /></AreaScope>}
              {config && <AreaScope key={`forms-${config.id}`} area="automation"><FormsEncryptionCard numberId={config.id} canEdit={limited ? atLeast(roleFor('automation'), 'admin') : canEditSettings} /></AreaScope>}
              {/* The access-token path: ids, token, webhook address and Meta's setup steps. */}
              {config && tokenForm}
            </TabsContent>
          </Tabs>
        ) : (
          <>
            {numbersList}
            {tokenForm}
          </>
        )}
      </div>
  );
}

'use client';

// The Meta ads connection of the workspace: its state, and connecting (Facebook Login for Business), choosing the
// ad account and Page, saving the Conversions API choices and disconnecting. Settings > Ads (meta-ads-card.tsx) and
// the Setup and Conversions views of the Ads page (ads-setup-page.tsx) both use it. The Facebook SDK is loaded only
// after an admin presses Connect, and only when the status route says ads are on. Tokens are never kept here.

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { useConfirm } from '@/components/ui/confirm-dialog';
import { authFetch } from '@/lib/auth/client';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';
import type { LinkedPage } from '@/lib/meta-ads/pages';

const SDK_SRC = 'https://connect.facebook.net/en_US/sdk.js';
const GRAPH_VERSION = 'v27.0';
export const META_ADS_FEATURES = ['insights', 'leads', 'capi'] as const;
export type MetaAdsFeature = (typeof META_ADS_FEATURES)[number];
const ERRORS = new Set([
  'meta_ads_not_enabled', 'not_connected', 'already_connected', 'start_again', 'page_in_use', 'token_invalid', 'invalid_choice',
  'revoke_failed', 'meta_error', 'rate_limited', 'missing_scope', 'invalid_number', 'invalid_request', 'forbidden',
]);

type MissingScopes = Record<MetaAdsFeature, string[]>;
/** One of several logins, with what its own grant lacks. */
export type MetaAdsLogin = MetaAdConnectionDto & { missingScopes: MissingScopes & { manage?: string[]; create?: string[] } };

export type MetaAdsStatus =
  | { enabled: false; reason: string; connection: null; missingScopes: MissingScopes }
  | {
    enabled: true; appId: string; loginConfigId: string; connection: MetaAdConnectionDto | null; missingScopes: MissingScopes;
    /** Ads can be made and changed here (META_ADS_MANAGE_ENABLED). */
    manageEnabled?: boolean;
    /** Only while several logins are on. */
    multiLogin?: true;
    /** Every live login, oldest first, one still being connected last; while several are on or there are several. */
    connections?: MetaAdsLogin[];
    pages?: LinkedPage[];
  };

export interface MetaAdsChoices {
  adAccounts: { id: string; name: string | null; currency: string | null }[];
  pages: { id: string; name: string | null }[];
}

/** With several logins some refusals mean something else than with one: error code -> text below Settings.metaAds.logins.errors. */
type ErrorTexts = Record<string, 'taken' | 'lost' | 'unknown' | 'tooManyPages'>;
const TAKEN: ErrorTexts = { page_in_use: 'taken', invalid_choice: 'taken' };
export const PAGE_ERRORS: ErrorTexts = { page_in_use: 'taken', limit_reached: 'tooManyPages' };

/**
 * What a Facebook login did while several are on. Whose it is, is decided in Facebook's window: it can renew the login that
 * was asked for, renew another one, or begin a new one that still needs its ad account and Page.
 */
export const loginOutcome = (asked: string | null, got: Pick<MetaAdConnectionDto, 'id' | 'status'>): 'renewed' | 'otherRenewed' | 'otherNew' | 'new' =>
  got.status === 'pending' ? (asked ? 'otherNew' : 'new') : got.id === asked ? 'renewed' : 'otherRenewed';

type FbSdk = NonNullable<Window['FB']>;
let sdkPromise: Promise<FbSdk> | null = null;

/** Loads the Facebook JS SDK once, on demand. */
function loadSdk(appId: string): Promise<FbSdk> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<FbSdk>((resolve, reject) => {
    const ready = () => {
      if (!window.FB) return reject(new Error('sdk'));
      window.FB.init({ appId, autoLogAppEvents: false, xfbml: false, version: GRAPH_VERSION });
      resolve(window.FB);
    };
    if (window.FB) return ready();
    window.fbAsyncInit = ready;
    const script = document.createElement('script');
    script.src = SDK_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('sdk'));
    };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

export const loginName = (login: Pick<MetaAdConnectionDto, 'status' | 'adAccountName' | 'adAccountId'>, t: (key: 'logins.newLogin') => string) =>
  login.adAccountName ?? login.adAccountId ?? t('logins.newLogin');

/** Before one of several logins ends: which one, and what stops with it. One that was never finished stops nothing. */
export const disconnectQuestion = (login: Pick<MetaAdConnectionDto, 'status' | 'adAccountName' | 'adAccountId'>,
  t: (key: 'logins.newLogin' | 'logins.disconnectConfirm' | 'logins.disconnectBody', values?: { name: string }) => string) => ({
  title: t('logins.disconnectConfirm', { name: loginName(login, t) }),
  ...(login.status === 'pending' ? {} : { body: t('logins.disconnectBody') }),
});

/** `onChanged` runs after anything here changed the connection. */
export function useMetaConnection({ canEdit, onChanged }: { canEdit: boolean; onChanged?: () => void }) {
  const t = useTranslations('Settings.metaAds');
  const confirm = useConfirm();
  const [status, setStatus] = useState<MetaAdsStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<MetaAdsChoices | null>(null);
  const [choicesFailed, setChoicesFailed] = useState(false);
  const [adAccountId, setAdAccountId] = useState('');
  const [pageId, setPageId] = useState('');

  const errorText = useCallback(
    (code: unknown) => (typeof code === 'string' && ERRORS.has(code) ? t(`errors.${code}`) : t('errors.generic')),
    [t],
  );

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/status', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setStatus((await res.json()) as MetaAdsStatus);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const connection = status?.enabled ? status.connection : null;
  /** Every login, one still being connected last; null while there can be only one (then everything works as with one). */
  const logins = status?.enabled ? status.connections ?? null : null;
  const multi = !!status?.enabled && !!status.multiLogin;
  const pending = (logins?.at(-1) ?? connection)?.status === 'pending';
  /** With a list every action names its login: without a name the server takes the connected one. */
  const connectionUrl = (id: string | undefined) => `/api/meta-ads/connection${logins && id ? `?connectionId=${id}` : ''}`;

  // A pending connection needs the ad account and Page choice.
  useEffect(() => {
    if (!pending || !canEdit || choices) return;
    let live = true;
    void (async () => {
      const res = await authFetch('/api/meta-ads/connect/choices', { cache: 'no-store' }).catch(() => null);
      const json = await res?.json().catch(() => ({})) ?? {};
      if (!live) return;
      if (!res?.ok) toast.error(errorText(json.error));
      setChoicesFailed(!res?.ok);
      setChoices(res?.ok ? json as MetaAdsChoices : { adAccounts: [], pages: [] });
    })();
    return () => {
      live = false;
    };
  }, [pending, canEdit, choices, errorText]);

  /** A new choice, for whichever login is being connected now. */
  const clearChoice = () => {
    setChoices(null);
    setAdAccountId('');
    setPageId('');
  };

  const call = async (url: string, init: RequestInit, texts: ErrorTexts = {}): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    try {
      const res = await authFetch(url, init);
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const own = logins && typeof json.error === 'string' ? texts[json.error] : undefined;
        toast.error(own ? t(`logins.errors.${own}`) : logins && res.status === 402 ? t('logins.errors.plan')
          : res.status === 429 && !json.error ? t('errors.rate_limited') : errorText(json.error));
        // The login being connected is another one now: show its choices, or that it is gone.
        if (json.error === 'start_again') {
          clearChoice();
          await load();
        }
        return null;
      }
      return json;
    } catch {
      toast.error(t('errors.generic'));
      return null;
    } finally {
      setBusy(false);
    }
  };

  /** The Facebook window: its user token, or null when it was closed or could not open. */
  const logIn = async (): Promise<string | null> => {
    if (!status?.enabled) return null;
    setBusy(true);
    try {
      const fb = await loadSdk(status.appId);
      // The popup's user token, not a code: a JavaScript SDK login code cannot be
      // exchanged server side (Meta ties it to an internal redirect address).
      const accessToken = await new Promise<string | null>((resolve) => {
        fb.login((response) => resolve(response.authResponse?.accessToken ?? null), {
          config_id: status.loginConfigId,
        });
      });
      if (!accessToken) toast.error(t('loginCancelled'));
      return accessToken;
    } catch {
      toast.error(t('sdkFailed'));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const exchange = async (accessToken: string) => {
    const json = await call('/api/meta-ads/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    }, { invalid_choice: 'lost', token_invalid: 'unknown' });
    if (json) clearChoice();
    return json as { connection: MetaAdConnectionDto } | null;
  };

  /** Says what the Facebook login did, when that is not simply "choose the ad account and Page". */
  const sayOutcome = (asked: string | null, got: MetaAdConnectionDto) => {
    const outcome = loginOutcome(asked, got);
    if (outcome === 'renewed') toast.success(t('statusActive'));
    else if (outcome !== 'new') toast.info(t(`logins.${outcome}`));
  };

  const connect = async () => {
    const accessToken = await logIn();
    const json = accessToken ? await exchange(accessToken) : null;
    if (json) {
      if (multi) sayOutcome(null, json.connection);
      await load();
      onChanged?.();
    }
  };

  /** A new Facebook login for a connection that expired or lacks a permission. With several logins on the server renews it in
   *  place. Otherwise it takes one only when nothing is connected, so the old connection goes first, and only after the new
   *  login worked. */
  const reconnect = async (login: MetaAdConnectionDto | null = connection) => {
    if (multi) {
      if (!login || !(await confirm({ title: t('reconnectConfirm'), body: t('logins.reconnectBody'), confirmLabel: t('reconnect') }))) return;
      const token = await logIn();
      const json = token ? await exchange(token) : null;
      if (!json) return;
      sayOutcome(login.id, json.connection);
      await load();
      onChanged?.();
      return;
    }
    if (!(await confirm({ title: t('reconnectConfirm'), body: t('reconnectBody'), confirmLabel: t('reconnect') }))) return;
    const accessToken = await logIn();
    if (!accessToken || !(await call('/api/meta-ads/connection', { method: 'DELETE' }))) return;
    setAdAccountId('');
    setPageId('');
    await exchange(accessToken);
    await load();
    onChanged?.();
  };

  const finish = async () => {
    const json = await call('/api/meta-ads/connection', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adAccountId, pageId }),
    }, TAKEN);
    if (json) {
      toast.success(t('statusActive'));
      clearChoice();
      await load();
      onChanged?.();
    }
  };

  const saveCapi = async (patch: Record<string, unknown>, loginId = connection?.id) => {
    const json = await call(connectionUrl(loginId), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (json) {
      toast.success(t('capi.saved'));
      await load();
      onChanged?.();
    }
  };

  const disconnect = async (login: MetaAdConnectionDto | null = connection) => {
    const ask = logins && login ? disconnectQuestion(login, t) : { title: t('disconnectConfirm') };
    if (!(await confirm({ ...ask, confirmLabel: t('disconnect'), destructive: true }))) return;
    const json = await call(connectionUrl(login?.id), { method: 'DELETE' });
    if (json) {
      toast.success(t(logins ? 'logins.disconnected' : 'disconnected'));
      // The choice belongs to the login still being connected, not to another one that ended.
      if (!logins || login?.status === 'pending') clearChoice();
      await load();
      onChanged?.();
    // Some of its Pages may have been given up before Meta stopped answering.
    } else if (logins) await load();
  };

  /** Adds or removes a Page of a login, or sets the country of its leads' numbers. */
  const changePage = async (body: { action: 'add' | 'remove' | 'country'; pageId: string; connectionId?: string; countryCode?: string | null }) => {
    const json = await call('/api/meta-ads/pages', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, PAGE_ERRORS);
    if (!json) return false;
    toast.success(t('logins.pagesSaved'));
    await load();
    onChanged?.();
    return true;
  };

  /** The Pages a login manages that are not used here yet; null after an error, which was shown. */
  const findPages = async (loginId: string) =>
    (await call(`/api/meta-ads/pages?available=1&connectionId=${loginId}`, { cache: 'no-store' }))?.pages as MetaAdsChoices['pages'] | undefined ?? null;

  return {
    status, connection, logins, multi, pending, changePage, findPages, load, loadFailed, busy, connect, reconnect, finish, disconnect, saveCapi,
    /** What a pending connection can choose from; null while it is read. */
    choices, choicesFailed, refreshChoices: () => setChoices(null),
    adAccountId, setAdAccountId, pageId, setPageId,
  };
}

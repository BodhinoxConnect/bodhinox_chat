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

export type MetaAdsStatus =
  | { enabled: false; reason: string; connection: null; missingScopes: Record<MetaAdsFeature, string[]> }
  | {
    enabled: true; appId: string; loginConfigId: string; connection: MetaAdConnectionDto | null; missingScopes: Record<MetaAdsFeature, string[]>;
    /** Only while several logins are on. */
    multiLogin?: true;
    /** Every live login, oldest first, one still being connected last; while several are on or there are several. */
    connections?: MetaAdConnectionDto[];
    pages?: LinkedPage[];
  };

export interface MetaAdsChoices {
  adAccounts: { id: string; name: string | null; currency: string | null }[];
  pages: { id: string; name: string | null }[];
}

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
  const pending = connection?.status === 'pending';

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

  const call = async (url: string, init: RequestInit): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    try {
      const res = await authFetch(url, init);
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(res.status === 429 && !json.error ? t('errors.rate_limited') : errorText(json.error));
        // The login being connected is another one now: show its choices, or that it is gone.
        if (json.error === 'start_again') {
          setChoices(null);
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
    });
    if (json) setChoices(null);
    return json;
  };

  const connect = async () => {
    const accessToken = await logIn();
    if (accessToken && await exchange(accessToken)) {
      await load();
      onChanged?.();
    }
  };

  /** A new Facebook login for a connection that expired or lacks a permission. The server takes one only when nothing is
   *  connected, so the old connection goes first, and only after the new login worked. */
  const reconnect = async () => {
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
    });
    if (json) {
      toast.success(t('statusActive'));
      setChoices(null);
      await load();
      onChanged?.();
    }
  };

  const saveCapi = async (patch: Record<string, unknown>) => {
    const json = await call('/api/meta-ads/connection', {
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

  const disconnect = async () => {
    if (!(await confirm({ title: t('disconnectConfirm'), confirmLabel: t('disconnect'), destructive: true }))) return;
    const json = await call('/api/meta-ads/connection', { method: 'DELETE' });
    if (json) {
      toast.success(t('disconnected'));
      setChoices(null);
      setAdAccountId('');
      setPageId('');
      await load();
      onChanged?.();
    }
  };

  return {
    status, connection, pending, load, loadFailed, busy, connect, reconnect, finish, disconnect, saveCapi,
    /** What a pending connection can choose from; null while it is read. */
    choices, choicesFailed, refreshChoices: () => setChoices(null),
    adAccountId, setAdAccountId, pageId, setPageId,
  };
}

'use client';

/**
 * Browser side of Web Push: register /sw.js, subscribe this browser with the
 * server's VAPID key and hand the subscription to the API. The alert text is
 * passed to the service worker in its URL so it is shown in the member's
 * language (the push itself carries nothing). serviceWorkerUrl() is the only
 * place that URL is built; the installable app (v1.1-j) adds its offline page
 * text to it.
 */
import { authFetch } from '@/lib/auth/client';

export const PUSH_ENDPOINT = '/api/notifications/push-subscriptions';

export interface PushStatus {
  available: boolean;
  public_key: string | null;
  devices: number;
}

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Whether a subscription's application server key is this key (an unknown key counts as the same). */
function sameKey(current: ArrayBuffer | null | undefined, key: Uint8Array): boolean {
  if (!current) return true;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((byte, i) => byte === key[i]);
}

export interface PushLabels { title: string; body: string }
/** Text of the offline page the worker shows when a page cannot load. */
export interface OfflineLabels { title: string; body: string; retry: string; lang: string }

/** The worker's URL. Without `offline` the worker handles push only and has no fetch handler. */
export function serviceWorkerUrl(labels: PushLabels, offline?: OfflineLabels | null): string {
  const params = new URLSearchParams({ title: labels.title, body: labels.body });
  if (offline) {
    params.set('pwa', '1');
    params.set('ot', offline.title);
    params.set('ob', offline.body);
    params.set('or', offline.retry);
    params.set('lang', offline.lang);
  }
  return `/sw.js?${params.toString()}`;
}

/** The offline text in a registered worker's URL; null for a push-only worker. */
export function offlineLabelsFrom(scriptUrl: string | undefined): OfflineLabels | null {
  if (!scriptUrl) return null;
  const params = new URL(scriptUrl, 'http://localhost').searchParams;
  if (params.get('pwa') !== '1') return null;
  return { title: params.get('ot') ?? '', body: params.get('ob') ?? '', retry: params.get('or') ?? '', lang: params.get('lang') ?? '' };
}

async function registeredOfflineLabels(): Promise<OfflineLabels | null> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  // The newest worker first: one that is still installing is about to replace the active one.
  return offlineLabelsFrom((reg?.installing ?? reg?.waiting ?? reg?.active)?.scriptURL);
}

async function registration(labels: PushLabels): Promise<ServiceWorkerRegistration> {
  // Turning push on must not drop the offline page of the installable app.
  return navigator.serviceWorker.register(serviceWorkerUrl(labels, await registeredOfflineLabels()), { scope: '/' });
}

/**
 * Registers the worker with its offline page, or, while the installable app is off, takes the offline
 * page away from a worker registered earlier (it never creates one then). Never throws.
 */
export async function syncPwaWorker(enabled: boolean, labels: PushLabels, offline: OfflineLabels): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    if (enabled) {
      await navigator.serviceWorker.register(serviceWorkerUrl(labels, offline), { scope: '/' });
    } else if (await registeredOfflineLabels()) {
      await navigator.serviceWorker.register(serviceWorkerUrl(labels), { scope: '/' });
      // Nothing updates the installed app's unread number any more: do not leave an old one there.
      if ('clearAppBadge' in navigator) await navigator.clearAppBadge();
    }
  } catch { /* blocked or private browsing: the app works without a worker */ }
}

/** This browser's current push subscription, if any. */
export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (await reg?.pushManager.getSubscription()) ?? null;
}

export type EnablePushResult = 'enabled' | 'denied' | 'unsupported' | 'failed';

/** Ask for permission, subscribe and register this browser with the server. */
export async function enablePush(publicKey: string, labels: { title: string; body: string }): Promise<EnablePushResult> {
  if (!pushSupported()) return 'unsupported';
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') return 'denied';
  try {
    const reg = await registration(labels);
    await navigator.serviceWorker.ready;
    const serverKey = keyBytes(publicKey);
    let existing = await reg.pushManager.getSubscription();
    // A subscription made with an older VAPID key would be refused by the push service: replace it.
    if (existing && !sameKey(existing.options.applicationServerKey, serverKey)) {
      await existing.unsubscribe().catch(() => false);
      existing = null;
    }
    const subscription = existing ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
    const response = await authFetch(PUSH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription.toJSON()),
    });
    return response.ok ? 'enabled' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Tell the server which session uses this browser now (names and messages go only to a live one). Never throws. */
export async function claimPushDevice(): Promise<void> {
  try {
    const subscription = await currentPushSubscription();
    if (!subscription) return;
    await authFetch(PUSH_ENDPOINT, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
  } catch { /* the device keeps getting generic alerts */ }
}

/** Forget this browser on the server and unsubscribe it. */
export async function disablePush(): Promise<void> {
  const subscription = await currentPushSubscription();
  if (!subscription) return;
  await authFetch(PUSH_ENDPOINT, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  }).catch(() => undefined);
  await subscription.unsubscribe().catch(() => false);
}

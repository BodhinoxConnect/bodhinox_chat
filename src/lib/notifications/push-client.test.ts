import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => h);

import { claimPushDevice, enablePush, offlineLabelsFrom, serviceWorkerUrl, syncPwaWorker } from './push-client';

const push = { title: 'Bodhinox', body: 'You have a new notification' };
const offline = { title: 'Sin conexión', body: 'Revisa & reintenta', retry: 'Reintentar', lang: 'es' };
const PUSH_URL = '/sw.js?title=Bodhinox&body=You+have+a+new+notification';

const subscription = { options: { applicationServerKey: null }, toJSON: () => ({ endpoint: 'e' }) };
const register = vi.fn();
const getRegistration = vi.fn();

beforeEach(() => {
  register.mockResolvedValue({ pushManager: { getSubscription: async () => subscription } });
  getRegistration.mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { serviceWorker: { register, getRegistration, ready: Promise.resolve() } });
});
afterEach(() => vi.unstubAllGlobals());

const registered = (url: string, slot = 'active') => ({ installing: null, waiting: null, active: null, [slot]: { scriptURL: `https://app.example.test${url}` } });

describe('serviceWorkerUrl', () => {
  it('is the same push-only URL as before without offline text', () => {
    expect(serviceWorkerUrl(push)).toBe(PUSH_URL);
    expect(serviceWorkerUrl(push, null)).toBe(PUSH_URL);
  });

  it('adds the offline text in a fixed order and reads it back', () => {
    const url = serviceWorkerUrl(push, offline);
    expect([...new URL(url, 'https://x.test').searchParams.keys()]).toEqual(['title', 'body', 'pwa', 'ot', 'ob', 'or', 'lang']);
    expect(offlineLabelsFrom(url)).toEqual(offline);
    expect(offlineLabelsFrom(PUSH_URL)).toBeNull();
    expect(offlineLabelsFrom(undefined)).toBeNull();
  });
});

describe('syncPwaWorker', () => {
  it('on: registers the worker with the offline page', async () => {
    await syncPwaWorker(true, push, offline);
    expect(register.mock.calls).toEqual([[serviceWorkerUrl(push, offline), { scope: '/' }]]);
  });

  it('off: never registers a worker, and leaves a push-only one alone', async () => {
    await syncPwaWorker(false, push, offline);
    getRegistration.mockResolvedValue(registered(PUSH_URL));
    await syncPwaWorker(false, push, offline);
    expect(register).not.toHaveBeenCalled();
  });

  it('off: takes the offline page away from a worker registered while on, and clears the badge', async () => {
    const clearAppBadge = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { serviceWorker: { register, getRegistration }, clearAppBadge });
    getRegistration.mockResolvedValue(registered(serviceWorkerUrl(push, offline)));
    await syncPwaWorker(false, push, offline);
    expect(register.mock.calls).toEqual([[PUSH_URL, { scope: '/' }]]);
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it('never throws: no service worker support, or a refused registration', async () => {
    register.mockRejectedValue(new Error('SecurityError'));
    await expect(syncPwaWorker(true, push, offline)).resolves.toBeUndefined();
    vi.stubGlobal('navigator', {});
    await expect(syncPwaWorker(true, push, offline)).resolves.toBeUndefined();
  });
});

describe('enablePush', () => {
  beforeEach(() => {
    const Notification = { permission: 'granted' };
    vi.stubGlobal('Notification', Notification);
    vi.stubGlobal('window', { PushManager: class {}, Notification });
    h.authFetch.mockResolvedValue({ ok: true });
  });

  it('registers the same URL as before when the app is not installable', async () => {
    expect(await enablePush('AAAA', push)).toBe('enabled');
    expect(register.mock.calls).toEqual([[PUSH_URL, { scope: '/' }]]);
  });

  it.each(['active', 'installing'])('keeps the offline page of an %s worker', async (slot) => {
    getRegistration.mockResolvedValue(registered(serviceWorkerUrl({ title: 'old', body: 'old' }, offline), slot));
    expect(await enablePush('AAAA', push)).toBe('enabled');
    expect(register.mock.calls[0][0]).toBe(serviceWorkerUrl(push, offline));
  });
});

describe('claimPushDevice', () => {
  beforeEach(() => {
    h.authFetch.mockReset();
    vi.stubGlobal('Notification', {});
    vi.stubGlobal('window', { PushManager: class {}, Notification: {} });
  });

  it('sends only this browser’s endpoint, and nothing without a subscription', async () => {
    await claimPushDevice();
    expect(h.authFetch).not.toHaveBeenCalled();
    getRegistration.mockResolvedValue({ pushManager: { getSubscription: async () => ({ endpoint: 'https://push.example.test/1' }) } });
    await claimPushDevice();
    expect(h.authFetch.mock.calls).toEqual([['/api/notifications/push-subscriptions',
      expect.objectContaining({ method: 'PATCH', body: '{"endpoint":"https://push.example.test/1"}' })]]);
    h.authFetch.mockRejectedValue(new Error('offline'));
    await expect(claimPushDevice()).resolves.toBeUndefined();
  });
});

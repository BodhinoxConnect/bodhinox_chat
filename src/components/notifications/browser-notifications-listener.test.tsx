// The dashboard's region check: one full reload when the page is drawn in another region format than the member's,
// never a loop, nothing while the switch is off. No DOM here: effects run during the render.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ state: null as Record<string, unknown> | null, refresh: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useEffect = (run: () => void) => { run(); };
  return { ...actual, default: { ...actual, useEffect }, useEffect };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }));
vi.mock('next-intl', () => ({ useLocale: () => 'en' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a' }) }));
vi.mock('@/hooks/use-browser-notifications', () => ({ useBrowserNotifications: () => undefined }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string) => (url.includes('locale') && !h.state ? new Response(null, { status: 500 }) : Response.json(h.state ?? {})),
}));

import { enableRegionFormats, REGION_COOKIE } from '@/lib/format/region';
import { currentMessageSound, MESSAGE_SOUND_EVENT, setMessageSound } from '@/lib/notifications/message-sound-store';
import { isQuietNow, setQuietHours } from '@/lib/notifications/quiet-hours-store';
import { BrowserNotificationsListener } from './browser-notifications-listener';

const reload = vi.fn();
let storage: Map<string, string>;
let leave = () => {};

/** One page load with this region cookie, the locale answer naming `effective` as the member's region. */
async function load(cookie: string | null, effective: string | null, extra: Record<string, unknown> = {}) {
  vi.stubGlobal('document', { cookie: cookie ? `${REGION_COOKIE}=${cookie}` : '' });
  leave = enableRegionFormats();
  h.state = { effective: 'en', effective_region: effective, ...extra };
  renderToStaticMarkup(<BrowserNotificationsListener />);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  storage = new Map();
  vi.stubGlobal('window', {
    addEventListener: () => undefined, removeEventListener: () => undefined, location: { reload },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
  });
});
afterEach(() => { leave(); vi.unstubAllGlobals(); });

it('does nothing when the page already has the member’s region, or none is chosen or offered', async () => {
  await load('de-DE', 'de-DE');
  await load(null, null);
  await load(null, null, { effective_region: undefined });
  expect(reload).not.toHaveBeenCalled();
  expect(h.refresh).not.toHaveBeenCalled();
});

it('reloads once when the region was changed elsewhere, and again for the next change', async () => {
  await load('de-DE', 'en-US');
  expect(reload).toHaveBeenCalledTimes(1);
  await load('en-US', 'en-US');
  expect(reload).toHaveBeenCalledTimes(1);
  await load('en-US', 'de-DE');
  await load('de-DE', 'de-DE');
  await load('de-DE', 'en-US');
  expect(reload).toHaveBeenCalledTimes(3);
});

it('reloads to today’s formats once the switch is turned off', async () => {
  await load('de-DE', null);
  expect(reload).toHaveBeenCalledTimes(1);
});

it('never loops in a browser that cannot keep the cookie or the marker', async () => {
  await load(null, 'de-DE');
  await load(null, 'de-DE');
  expect(reload).toHaveBeenCalledTimes(1);
  window.sessionStorage.setItem = () => { throw new Error('blocked'); };
  storage.clear();
  await load(null, 'de-DE');
  expect(reload).toHaveBeenCalledTimes(1);
});

it('a language change alone still only refreshes the messages', async () => {
  await load(null, null, { effective: 'es' });
  expect(reload).not.toHaveBeenCalled();
  expect(h.refresh).toHaveBeenCalledTimes(1);
});

it('a failed locale answer changes nothing', async () => {
  vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=de-DE` });
  leave = enableRegionFormats();
  h.state = null;
  renderToStaticMarkup(<BrowserNotificationsListener />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reload).not.toHaveBeenCalled();
});

it('follows quiet hours saved in another tab, in this workspace only, even before the first load answered', async () => {
  const channels: { onmessage?: (event: { data: unknown }) => void }[] = [];
  const target = Object.assign(new EventTarget(), {
    location: { reload }, sessionStorage: window.sessionStorage,
    BroadcastChannel: class { onmessage = undefined; constructor() { channels.push(this); } close() {} },
  });
  vi.stubGlobal('window', target);
  const at = (enabled: boolean) => ({ enabled, start: '00:00', end: '23:59', time_zone: 'UTC', allow_mentions: true });
  const noon = new Date('2026-12-23T12:00:00Z');
  await load(null, null, { quiet_hours: at(false) });
  expect(isQuietNow(noon)).toBe(false);
  channels[0].onmessage!({ data: { accountId: 'b', quiet_hours: at(true) } });
  expect(isQuietNow(noon)).toBe(false);
  channels[0].onmessage!({ data: { accountId: 'a', quiet_hours: at(true) } });
  expect(isQuietNow(noon)).toBe(true);
  // The sound choice is not touched by it.
  expect(currentMessageSound()).toBeNull();

  const late = load(null, null, { quiet_hours: at(false) });
  channels[1].onmessage!({ data: { accountId: 'a', quiet_hours: at(true) } });
  await late;
  expect(isQuietNow(noon)).toBe(true);
  setQuietHours(null);
});

it('turns the sound off when another tab did, in this workspace only, even before the first load answered', async () => {
  const channels: { onmessage?: (event: { data: unknown }) => void }[] = [];
  const target = Object.assign(new EventTarget(), {
    location: { reload }, sessionStorage: window.sessionStorage,
    BroadcastChannel: class { onmessage = undefined; constructor() { channels.push(this); } close() {} },
  });
  vi.stubGlobal('window', target);
  const on = { enabled: true, volume: 40 };
  await load(null, null, { message_sound: on });
  expect(currentMessageSound()).toEqual(on);
  channels[0].onmessage!({ data: { accountId: 'b', enabled: false, volume: 40 } });
  expect(currentMessageSound()).toEqual(on);
  channels[0].onmessage!({ data: { accountId: 'a', enabled: false, volume: 40 } });
  expect(currentMessageSound()).toEqual({ enabled: false, volume: 40 });

  const late = load(null, null, { message_sound: on });
  target.dispatchEvent(new CustomEvent(MESSAGE_SOUND_EVENT, { detail: { enabled: false, volume: 10 } }));
  await late;
  expect(currentMessageSound()).toEqual({ enabled: false, volume: 10 });
  setMessageSound(null);
});

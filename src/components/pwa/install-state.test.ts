import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Mod = typeof import('./install-state');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1';
const DAY = 86_400_000;

let mod: Mod;
let standalone = false;
let stored: Map<string, string>;

beforeEach(async () => {
  vi.resetModules();
  standalone = false;
  stored = new Map();
  vi.stubGlobal('navigator', { userAgent: 'Chrome', platform: 'Win32', maxTouchPoints: 0 });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: standalone }) });
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) });
  mod = await import('./install-state');
});
afterEach(() => vi.unstubAllGlobals());

function promptEvent(outcome: 'accepted' | 'dismissed') {
  return Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => undefined), userChoice: Promise.resolve({ outcome }) });
}

describe('installState', () => {
  const base = { enabled: true, standalone: false, hasPrompt: false, userAgent: 'Firefox', maxTouchPoints: 0, platform: 'Win32' };

  it('off wins over everything, then installed, then the prompt, then iPhone and iPad', () => {
    expect(mod.installState({ ...base, enabled: false, standalone: true, hasPrompt: true, userAgent: IPHONE })).toBe('off');
    expect(mod.installState({ ...base, standalone: true, hasPrompt: true, userAgent: IPHONE })).toBe('installed');
    expect(mod.installState({ ...base, hasPrompt: true })).toBe('promptable');
    expect(mod.installState({ ...base, userAgent: IPHONE, maxTouchPoints: 5, platform: 'iPhone' })).toBe('ios');
    expect(mod.installState({ ...base, userAgent: 'Macintosh Safari/605.1.15', maxTouchPoints: 5, platform: 'MacIntel' })).toBe('ios');
    // Inside the Instagram app there is no Add to Home Screen.
    expect(mod.installState({ ...base, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Instagram 350.0', maxTouchPoints: 5, platform: 'iPhone' })).toBe('unavailable');
    expect(mod.installState({ ...base, userAgent: 'Macintosh Safari/605.1.15', platform: 'MacIntel' })).toBe('unavailable');
    expect(mod.installState(base)).toBe('unavailable');
  });
});

describe('the install offer', () => {
  it('comes back 30 days after Not now; an unreadable value does not hide it', () => {
    const now = 1_800_000_000_000;
    expect(mod.shouldShowBanner(now, null)).toBe(true);
    expect(mod.shouldShowBanner(now, 'x')).toBe(true);
    expect(mod.shouldShowBanner(now, String(now))).toBe(false);
    expect(mod.shouldShowBanner(now, String(now - 30 * DAY + 1))).toBe(false);
    expect(mod.shouldShowBanner(now, String(now - 30 * DAY))).toBe(true);
  });

  it('Not now is remembered, also where storage is blocked', () => {
    expect(mod.bannerDismissed()).toBe(false);
    mod.dismissBanner();
    expect(stored.has(mod.DISMISSED_KEY)).toBe(true);
    stored.clear();
    expect(mod.bannerDismissed()).toBe(true);
  });

  it('keeps the browser prompt, uses it once and follows the install', async () => {
    const target = new EventTarget();
    const onInstalled = vi.fn();
    expect(mod.currentInstallState()).toBe('off');
    const stop = mod.watchInstall(target as unknown as Window, onInstalled);
    expect(mod.currentInstallState()).toBe('unavailable');
    expect(await mod.promptInstall()).toBe('unavailable');

    const event = promptEvent('dismissed');
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(mod.currentInstallState()).toBe('promptable');
    expect(await mod.promptInstall()).toBe('dismissed');
    expect(event.prompt).toHaveBeenCalledOnce();
    expect(await mod.promptInstall()).toBe('unavailable');

    target.dispatchEvent(promptEvent('accepted'));
    target.dispatchEvent(new Event('appinstalled'));
    expect(onInstalled).toHaveBeenCalledOnce();
    expect(mod.currentInstallState()).toBe('installed');

    stop();
    expect(mod.currentInstallState()).toBe('off');
    const late = promptEvent('accepted');
    target.dispatchEvent(late);
    expect(late.defaultPrevented).toBe(false);
  });

  it('picks up a prompt that came before React was ready, once', async () => {
    const target = Object.assign(new EventTarget(), { __pwaPrompt: null as ReturnType<typeof promptEvent> | null });
    new Function('addEventListener', 'window', mod.PROMPT_CAPTURE_SCRIPT)(target.addEventListener.bind(target), target);
    const early = promptEvent('dismissed');
    target.dispatchEvent(early);
    expect(early.defaultPrevented).toBe(true);

    const stop = mod.watchInstall(target as unknown as Window, vi.fn());
    expect(mod.currentInstallState()).toBe('promptable');
    expect(await mod.promptInstall()).toBe('dismissed');
    expect(early.prompt).toHaveBeenCalledOnce();

    // A later one reaches both listeners; once used it must not come back after leaving and returning.
    target.dispatchEvent(promptEvent('dismissed'));
    expect(await mod.promptInstall()).toBe('dismissed');
    stop();
    mod.watchInstall(target as unknown as Window, vi.fn());
    expect(mod.currentInstallState()).toBe('unavailable');
  });

  it('knows an installed app from the display mode or the iPhone flag', () => {
    expect(mod.isStandalone()).toBe(false);
    standalone = true;
    expect(mod.isStandalone()).toBe(true);
    standalone = false;
    vi.stubGlobal('navigator', { standalone: true });
    expect(mod.isStandalone()).toBe(true);
  });
});

// A sign-up window's code and its number arrive apart, in any order, and only a pair is sent on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Done = (response: { authResponse?: { code?: string } | null }) => void;
const h = vi.hoisted(() => ({ opened: [] as { done: unknown; options: Record<string, unknown> }[], loads: [] as unknown[][] }));
vi.mock('@/lib/meta-ads/login-popup', () => ({
  loadMetaSdk: async (...args: unknown[]) => { h.loads.push(args); return { login: (done: unknown, options: Record<string, unknown>) => { h.opened.push({ done, options }); } }; },
}));
import { signupWindows } from './signup-windows';

const target = new EventTarget();
const message = (data: unknown, origin = 'https://www.facebook.com') =>
  target.dispatchEvent(Object.assign(new Event('message'), { origin, data: JSON.stringify(data) }));
const picked = (phone: string) => ({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '555', phone_number_id: phone } });
const answer = (window: number, code?: string) => (h.opened[window].done as Done)({ authResponse: code ? { code } : null });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('signupWindows', () => {
  let stop: () => void, login: ReturnType<typeof signupWindows>['login'];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', target);
    Object.assign(h, { opened: [], loads: [] });
    const windows = signupWindows({ appId: '1', configId: '2', coexistence: false });
    login = windows.login;
    stop = windows.listen();
  });
  afterEach(() => { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('opens the website\'s sign-up, without the WhatsApp Business app path', async () => {
    void login();
    await settle();
    expect(h.loads[0]).toEqual(['1', 'v27.0']);
    expect(h.opened[0].options).toEqual({ config_id: '2', response_type: 'code', override_default_response_type: true,
      extras: { version: 'v5', features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }] } });
  });

  it('pairs the number with the code, whichever comes first', async () => {
    const first = login();
    await settle();
    message(picked('777'));
    answer(0, 'c1');
    expect(await first).toEqual({ code: 'c1', waba_id: '555', phone_number_id: '777' });
    const second = login();
    await settle();
    answer(1, 'c2');
    await settle();
    message(picked('888'));
    expect(await second).toEqual({ code: 'c2', waba_id: '555', phone_number_id: '888' });
  });

  it('gives the first window\'s number after a second press', async () => {
    const first = login();
    void login();
    await settle();
    message(picked('777'));
    answer(0, 'c1');
    expect(await first).toEqual({ code: 'c1', waba_id: '555', phone_number_id: '777' });
  });

  it('names a closed window, a missing number and a number of the WhatsApp Business app', async () => {
    const closed = login();
    await settle();
    // A number whose window gave no code is not kept for the next one.
    message(picked('777'));
    answer(0);
    expect(await closed).toBe('cancelled');
    const missing = login();
    await settle();
    message(picked('777'), 'https://elsewhere.test');
    answer(1, 'c1');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await missing).toBe('noNumber');
    const app = login();
    await settle();
    message({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', data: { waba_id: '555' } });
    answer(2, 'c2');
    expect(await app).toBe('bizApp');
  });

  it('sends a number of the WhatsApp Business app to the website where the server connects those', async () => {
    stop();
    const windows = signupWindows({ appId: '1', configId: '2', coexistence: true });
    stop = windows.listen();
    const app = windows.login();
    await settle();
    // The window itself still does not offer that path.
    expect(h.opened[0].options).toMatchObject({ extras: { features: [{ enabled: false }] } });
    message({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', data: { waba_id: '555' } });
    answer(0, 'c1');
    expect(await app).toBe('bizAppWebsite');
  });
});

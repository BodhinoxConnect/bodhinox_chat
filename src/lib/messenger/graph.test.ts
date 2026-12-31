// The Meta calls that connect a Facebook Page (v2.3-f), on documented answers: fetch is stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { messengerConfig } from './config';
import { buildMessengerLoginUrl, exchangeMessengerCode, inspectToken, listSharedPages } from './graph';

const ENV = { MESSENGER_ENABLED: 'true', META_APP_ID: '111', META_APP_SECRET: 'test-only-old-secret,other', META_APP_SECRET_PRIMARY: 'test-only-secret',
  MESSENGER_LOGIN_CONFIG_ID: '222', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test/' };
const config = messengerConfig(ENV)!;
const LOGIN = 'EAAG-test-only-login', LONG = 'EAAG-test-only-long';
const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const asked = () => fetchMock.mock.calls.map(([url, init]) => ({ url: new URL(String(url)), bearer: (init as RequestInit & { headers?: Record<string, string> }).headers?.Authorization }));

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

describe('configuration', () => {
  it('needs the exact switch and every value; the primary secret comes first', () => {
    expect(config).toEqual({ appId: '111', appSecret: 'test-only-secret', configId: '222', redirectUri: 'https://app.example.test/api/messenger/callback' });
    for (const over of [{ MESSENGER_ENABLED: 'TRUE' }, { META_APP_ID: 'x' }, { META_APP_SECRET: '', META_APP_SECRET_PRIMARY: '' }, { MESSENGER_LOGIN_CONFIG_ID: '' },
      { MESSENGER_LOGIN_CONFIG_ID: 'abc' }, { META_PAGE_WEBHOOK_VERIFY_TOKEN: ' ' }, { APP_URL: '' }, { APP_URL: 'javascript:1' }])
      expect(messengerConfig({ ...ENV, ...over }), JSON.stringify(over)).toBeNull();
  });
});

describe('login', () => {
  it('opens the Login for Business dialog of our configuration and asks for a code, without a scope list', () => {
    const url = new URL(buildMessengerLoginUrl(config, 'n'.repeat(32)));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/dialog/oauth');
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: '111', config_id: '222', redirect_uri: config.redirectUri, response_type: 'code',
      override_default_response_type: 'true', state: 'n'.repeat(32) });
    expect(() => buildMessengerLoginUrl(config, 'short')).toThrow();
  });

  const login = (facts: Record<string, unknown>) => fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/debug_token')) return json({ data: { is_valid: true, app_id: '111', scopes: ['pages_messaging'], ...facts } });
    return json({ access_token: url.searchParams.has('fb_exchange_token') ? LONG : LOGIN });
  });
  it("keeps a system user's token, and makes a person's long-lived so its Page tokens last", async () => {
    login({ type: 'SYSTEM_USER' });
    expect(await exchangeMessengerCode(config, 'code')).toEqual({ token: LOGIN, permissions: ['pages_messaging'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    login({ type: 'USER' });
    expect((await exchangeMessengerCode(config, 'code')).token).toBe(LONG);
  });
  it('refuses a token of another app, or one Meta does not accept', async () => {
    for (const facts of [{ app_id: '999' }, { is_valid: false }]) {
      login(facts);
      await expect(exchangeMessengerCode(config, 'code')).rejects.toMatchObject({ code: 190 });
    }
  });
});

describe('inspectToken', () => {
  it('asks with the app token and reads the facts of a Page token', async () => {
    fetchMock.mockResolvedValue(json({ data: { is_valid: true, app_id: 111, type: 'PAGE', profile_id: 501, scopes: ['pages_messaging', 'Bad Scope', 7] } }));
    expect(await inspectToken(config, 'page-token')).toEqual({ valid: true, errorCode: null, type: 'PAGE', pageId: '501', permissions: ['pages_messaging'] });
    expect(asked()[0].bearer).toBe('Bearer 111|test-only-secret');
    expect(asked()[0].url.searchParams.get('input_token')).toBe('page-token');
  });
  it("keeps Meta's codes of a dead token, never its text", async () => {
    fetchMock.mockResolvedValue(json({ data: { is_valid: false, app_id: '111', error: { code: 190, subcode: 460, message: 'secret text' } } }));
    const facts = await inspectToken(config, 'page-token');
    expect(facts).toMatchObject({ valid: false, errorCode: '190:460' });
    expect(JSON.stringify(facts)).not.toContain('secret text');
  });
  it('throws on a failed call or an unclear answer, without a token or Meta text', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 190, message: 'bad page-token' } }, 400));
    const error = await inspectToken(config, 'page-token').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(`${error} ${JSON.stringify(error)}`).not.toContain('page-token');
    fetchMock.mockResolvedValue(json({}));
    await expect(inspectToken(config, 'page-token')).rejects.toMatchObject({ httpStatus: 502 });
  });
});

describe('listSharedPages', () => {
  it('follows every result page and names the tasks that are missing, on old and new Pages', async () => {
    fetchMock.mockImplementation(async (input: string) => (new URL(input).searchParams.get('after')
      ? json({ data: [{ id: '3', name: 'Reader', access_token: 'p3', tasks: ['ANALYZE', 'MESSAGING'] }, { id: '4', name: 'Silent', access_token: 'p4' }, { id: 'x' }, null].filter(Boolean) })
      : json({ data: [{ id: '1', name: ' Shop ', access_token: 'p1', tasks: ['MODERATE', 'MESSAGING', 'MANAGE'] },
        { id: '2', tasks: ['PROFILE_PLUS_MESSAGING', 'PROFILE_PLUS_MODERATE'] }], paging: { next: 'https://evil.example/', cursors: { after: 'c1' } } })));
    expect(await listSharedPages(LOGIN)).toEqual([
      { pageId: '1', name: 'Shop', pageToken: 'p1', missingTasks: [] },
      { pageId: '2', name: null, pageToken: null, missingTasks: [] },
      { pageId: '3', name: 'Reader', pageToken: 'p3', missingTasks: ['MODERATE'] },
      { pageId: '4', name: 'Silent', pageToken: 'p4', missingTasks: ['MESSAGING', 'MODERATE'] },
    ]);
    expect(asked().every(({ url, bearer }) => url.origin === 'https://graph.facebook.com' && bearer === `Bearer ${LOGIN}` && !url.search.includes(LOGIN))).toBe(true);
  });
});

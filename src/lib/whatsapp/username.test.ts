import { afterEach, describe, expect, it, vi } from 'vitest';

import { getNumberUsername, getUsernameSuggestions, MetaApiError, setNumberUsername } from './meta-api';
import { normalizeUsername, usernameEnabled, usernameProblem, usernameRefusal } from './username';

describe('usernameEnabled', () => {
  it('is on for exactly true', () => {
    expect(usernameEnabled({ WHATSAPP_USERNAME_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', 'false']) expect(usernameEnabled({ WHATSAPP_USERNAME_ENABLED: value })).toBe(false);
  });
});

describe('the rules of a name', () => {
  it.each(['abc', 'a.b_c', '_ab', 'my.shop_24', 'a'.repeat(35), 'shop.company', 'com.shop', 'wwwshop', 'shopcom', '24a'])('accepts %s', (name) => {
    expect(usernameProblem(name)).toBeNull();
  });
  it.each([
    ['', 'length'], ['ab', 'length'], ['a'.repeat(36), 'length'],
    ['my shop', 'characters'], ['señor', 'characters'], ['my-shop', 'characters'], ['दुकान', 'characters'], ['٣٤٥abc', 'characters'], ['MyShop', 'characters'],
    ['12345', 'letter'], ['1_2.3', 'letter'],
    ['.shop', 'dots'], ['shop.', 'dots'], ['my..shop', 'dots'],
    ['www.shop', 'www'], ['shop.com', 'domain'], ['shop.html', 'domain'],
  ])('refuses %s: %s', (name, problem) => {
    expect(usernameProblem(name)).toBe(problem);
  });
  it('takes the @, spaces around it and capital letters', () => {
    expect(normalizeUsername('  @My.Shop ')).toBe('my.shop');
    expect(usernameProblem(normalizeUsername('@@shop'))).toBe('characters');
  });
});

const meta = (httpStatus: number, code: number | null, subcode: number | null = null) => new MetaApiError('raw words of Meta', { httpStatus, code, subcode });

describe('usernameRefusal', () => {
  it.each([
    [meta(400, 10), 'no_permission'], [meta(403, 200), 'no_permission'],
    [meta(400, 33), 'number_unknown'], [meta(400, 100, 33), 'number_unknown'],
    [meta(400, 100), 'invalid_username'],
    [meta(400, 147001), 'taken'], [meta(400, 147002), 'limit_too_low'], [meta(400, 147003), 'linked_page'], [meta(400, 147004), 'linked_instagram'],
    [meta(400, 147005), 'other_number'], [meta(400, 147006), 'phone_app'], [meta(400, 147007), 'other_reserved'],
    [meta(400, 130429, 2655131), 'too_many_changes'], [meta(429, 130429), 'busy'], [meta(400, 4), 'busy'], [meta(400, 80007), 'busy'], [meta(429, null), 'busy'],
    [meta(400, 133010), 'not_registered'],
    [meta(400, 190), 'reconnect'], [meta(401, null), 'reconnect'],
    [meta(400, 999999), 'refused'], [meta(404, null), 'refused'],
    // Meta sends some clear refusals with a 5xx.
    [meta(500, 147001), 'taken'],
  ])('%o means %s', (error, code) => {
    expect(usernameRefusal(error)).toBe(code);
  });
  it.each([meta(500, null), meta(503, 2), meta(400, 1), meta(400, 2), meta(408, null), new DOMException('late', 'TimeoutError'), new TypeError('fetch failed'), new SyntaxError('no JSON'), undefined])(
    'an unclear answer stays unclear: %s', (error) => {
      expect(usernameRefusal(error)).toBeNull();
    });
});

describe('the calls to Meta', () => {
  afterEach(() => vi.unstubAllGlobals());
  const args = { phoneNumberId: '1000000001', accessToken: 'test-token' };
  const answer = (body: unknown, status = 200) => {
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  it('reads the name and its state', async () => {
    const fetch = answer({ username: 'my.shop', status: 'approved' });
    expect(await getNumberUsername(args)).toEqual({ username: 'my.shop', state: 'active' });
    expect(fetch.mock.calls[0][0]).toMatch(/^https:\/\/graph\.facebook\.com\/v[\d.]+\/1000000001\/username$/);
    expect(fetch.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer test-token' });
    answer({ username: 'my.shop', status: 'reserved' });
    expect(await getNumberUsername(args)).toEqual({ username: 'my.shop', state: 'reserved' });
    answer({ username: 'my.shop', status: 'something new' });
    expect(await getNumberUsername(args)).toEqual({ username: 'my.shop', state: null });
    answer({});
    expect(await getNumberUsername(args)).toEqual({ username: null, state: 'none' });
  });

  it('reads the suggestions', async () => {
    const fetch = answer({ data: [{ username_suggestions: ['one', 'two', 3] }, {}] });
    expect(await getUsernameSuggestions(args)).toEqual(['one', 'two']);
    expect(fetch.mock.calls[0][0]).toMatch(/\/1000000001\/username_suggestions$/);
    answer({});
    expect(await getUsernameSuggestions(args)).toEqual([]);
  });

  it('asks for a name once, never to take it from another number', async () => {
    const fetch = answer({ status: 'reserved' });
    expect(await setNumberUsername({ ...args, username: 'my.shop' })).toBe('reserved');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', body: '{"username":"my.shop"}' });
    answer({ success: true });
    expect(await setNumberUsername({ ...args, username: 'my.shop' })).toBeNull();
    answer({ error: { message: 'taken', code: 147001 } }, 400);
    await expect(setNumberUsername({ ...args, username: 'my.shop' })).rejects.toMatchObject({ code: 147001 });
  });
});

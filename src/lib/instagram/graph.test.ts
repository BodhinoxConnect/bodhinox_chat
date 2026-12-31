import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import {
  INSTAGRAM_GRAPH_VERSION,
  InstagramGraphInputError,
  buildAuthorizeUrl,
  exchangeCode,
  exchangeLongLived,
  getAccountInsights,
  getFollowersCount,
  getMe,
  isMetaThrottle,
  listMedia,
  listMediaPage,
  listRecentCaptions,
  quickRepliesFit,
  refreshToken,
  sendAttachment,
  sendPrivateReply,
  sendQuickReplies,
  sendText,
  subscribe,
} from './graph';

vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, op: (tx: unknown) => unknown) => op(h.tx) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
const h = vi.hoisted(() => ({
  intents: new Map<string, string>(),
  tx: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      const key = values[1] as string;
      if (sql.includes('INSERT INTO outbound_intents')) {
        const status = h.intents.get(key);
        // retryRejected is the last bound value (v2.4-i added variant_index before it).
        if (status === undefined || (status === 'failed' && values.at(-1) === true)) { h.intents.set(key, 'dispatching'); return [{ id: key }]; }
        return [];
      }
      return [{ status: h.intents.get(values[1] as string), result: null }];
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes("status='accepted'")) h.intents.set(values[1] as string, 'accepted');
      else h.intents.set(values[2] as string, values[0] as string);
      return 1;
    },
  },
}));

const TOKEN = 'IGAA-test-only-token';
const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  fetchMock.mockReset();
  h.intents.clear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function call(index = 0) {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return { url: new URL(url), init, headers: (init.headers ?? {}) as Record<string, string> };
}

describe('listRecentCaptions (v2.4-d)', () => {
  it('asks for id, caption, timestamp and permalink of 25 posts and keeps the whole caption', async () => {
    const long = `${'a'.repeat(2100)} #bx4k2p`;
    fetchMock.mockResolvedValueOnce(json({ data: [
      { id: '101', caption: long, timestamp: '2026-12-19T10:00:00+0000', permalink: 'https://www.instagram.com/p/ABC/' },
      { id: 'bad', caption: 'x' },
      { id: '102', caption: 'hi', timestamp: 'nope', permalink: 'https://evil.test/p/1' },
    ] }));
    const media = await listRecentCaptions('111', TOKEN);
    const { url } = call();
    expect(url.pathname).toBe(`/${INSTAGRAM_GRAPH_VERSION}/111/media`);
    expect(url.searchParams.get('fields')).toBe('id,caption,timestamp,permalink');
    expect(url.searchParams.get('limit')).toBe('25');
    expect(media).toEqual([
      { id: '101', caption: long, timestamp: '2026-12-19T10:00:00.000Z', permalink: 'https://www.instagram.com/p/ABC/' },
      { id: '102', caption: 'hi', timestamp: null, permalink: null },
    ]);
    expect(media[0].caption).toContain('#bx4k2p');
  });
});

describe('listMedia', () => {
  it('reads recent posts with the token in the header and keeps only checked fields', async () => {
    fetchMock.mockResolvedValueOnce(new Response(`{"data":[
      {"id":17912345678901234567,"caption":"  Diwali sale  ","media_type":"IMAGE","media_url":"https://scontent.cdninstagram.com/a.jpg",
       "permalink":"https://www.instagram.com/p/ABC/","timestamp":"2026-11-01T10:00:00+0000"},
      {"id":"222","media_type":"VIDEO","media_url":"https://x.test/v.mp4","thumbnail_url":"https://scontent.cdninstagram.com/t.jpg",
       "permalink":"https://evil.test/p/1"},
      {"id":"333","media_type":"STORY","media_url":"http://insecure.test/a.jpg","timestamp":"not a date"},
      {"id":"abc"}, null]}`, { status: 200 }));
    const posts = await listMedia('111', TOKEN);
    const { url, headers } = call();
    expect(url.pathname).toBe(`/${INSTAGRAM_GRAPH_VERSION}/111/media`);
    expect(url.searchParams.get('access_token')).toBeNull();
    expect(url.searchParams.get('limit')).toBe('50');
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(posts).toEqual([
      { id: '17912345678901234567', caption: 'Diwali sale', mediaType: 'IMAGE', previewUrl: 'https://scontent.cdninstagram.com/a.jpg',
        permalink: 'https://www.instagram.com/p/ABC/', timestamp: '2026-11-01T10:00:00.000Z', isReel: false },
      { id: '222', caption: null, mediaType: 'VIDEO', previewUrl: 'https://scontent.cdninstagram.com/t.jpg', permalink: null, timestamp: null, isReel: false },
      { id: '333', caption: null, mediaType: null, previewUrl: null, permalink: null, timestamp: null, isReel: false },
    ]);
  });

  it('marks reels, and pages with a checked cursor only while Meta reports a next page', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: [{ id: '501', media_type: 'VIDEO', media_product_type: 'REELS', thumbnail_url: 'https://scontent.cdninstagram.com/r.jpg' },
        { id: '502', media_type: 'IMAGE', media_product_type: 'FEED' }],
      paging: { cursors: { after: 'QVFIUabc' }, next: 'https://graph.instagram.com/next' },
    }), { status: 200 }));
    const page = await listMediaPage('111', TOKEN);
    expect(call().url.searchParams.get('fields')).toContain('media_product_type');
    expect(page.media.map((m) => [m.id, m.isReel])).toEqual([['501', true], ['502', false]]);
    expect(page.next).toBe('QVFIUabc');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [], paging: { cursors: { after: 'QVFIUend' } } }), { status: 200 }));
    expect((await listMediaPage('111', TOKEN, 'QVFIUabc')).next).toBeNull();
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get('after')).toBe('QVFIUabc');

    await expect(listMediaPage('111', TOKEN, 'x&fields=access_token')).rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses a bad account id before any request and keeps Meta’s text out of errors', async () => {
    await expect(listMedia('me/../x', TOKEN)).rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'secret detail', code: 190 } }, 401));
    const error = await listMedia('111', TOKEN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(String((error as Error).message)).not.toContain('secret detail');
  });
});

describe('instagram graph client', () => {
  it('sends to graph.instagram.com with the token only in the Authorization header', async () => {
    fetchMock.mockResolvedValueOnce(json({ recipient_id: '222', message_id: 'aWdfZAG1-test' }));
    await expect(sendText('111', TOKEN, '222', 'Hello')).resolves.toEqual({ messageId: 'aWdfZAG1-test', recipientId: '222' });
    const { url, headers, init } = call();
    expect(url.origin).toBe('https://graph.instagram.com');
    expect(url.pathname).toBe(`/${INSTAGRAM_GRAPH_VERSION}/111/messages`);
    expect(url.search).toBe('');
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({ recipient: { id: '222' }, message: { text: 'Hello' } });
  });

  it('adds the Human Agent tag only when asked', async () => {
    fetchMock.mockResolvedValueOnce(json({ message_id: 'm1' }));
    await sendText('111', TOKEN, '222', 'Hi', { humanAgentTag: true });
    expect(JSON.parse(call().init.body as string)).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' });
  });

  it('checks ids and the 1000-byte text cap before any request', async () => {
    await expect(sendText('11a', TOKEN, '222', 'x')).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(sendText('111', TOKEN, '../me', 'x')).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(sendText('111', TOKEN, '222', 'é'.repeat(501))).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(sendText('111', TOKEN, '222', '   ')).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(sendAttachment('111', TOKEN, '222', { type: 'image', url: 'http://insecure.example.test/a.png' }))
      .rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(sendQuickReplies('111', TOKEN, '222', 'Pick', Array.from({ length: 14 }, (_, i) => ({ title: `t${i}`, payload: `p${i}` }))))
      .rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).not.toHaveBeenCalled();
    // 1000 bytes exactly is allowed.
    fetchMock.mockResolvedValueOnce(json({ message_id: 'm1' }));
    await expect(sendText('111', TOKEN, '222', 'é'.repeat(500))).resolves.toMatchObject({ messageId: 'm1' });
  });

  it('builds attachments, quick replies and private replies', async () => {
    fetchMock.mockImplementation(async () => json({ message_id: "m1" }));
    await sendAttachment('111', TOKEN, '222', { type: 'file', url: 'https://cdn.example.test/a.pdf' });
    await sendQuickReplies('111', TOKEN, '222', 'Pick one', [{ title: 'Yes', payload: 'yes' }]);
    await sendPrivateReply('111', TOKEN, '333', 'Thanks for your comment');
    expect(JSON.parse(call(0).init.body as string).message).toEqual({ attachment: { type: 'file', payload: { url: 'https://cdn.example.test/a.pdf' } } });
    expect(JSON.parse(call(1).init.body as string).message).toEqual({
      text: 'Pick one', quick_replies: [{ content_type: 'text', title: 'Yes', payload: 'yes' }],
    });
    expect(JSON.parse(call(2).init.body as string)).toEqual({ recipient: { comment_id: '333' }, message: { text: 'Thanks for your comment' } });
  });

  it('sanitises Meta errors to code/subcode/fbtrace and never keeps Meta text', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'secret detail about +15550001111', code: 10, error_subcode: 2534022, fbtrace_id: 'TRACE' } }, 400));
    const error = await sendText('111', TOKEN, '222', 'Hi').catch((e: unknown) => e) as MetaApiError;
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error.message).toBe('Meta API error: 400');
    expect(error).toMatchObject({ code: 10, subcode: 2534022, fbtraceId: 'TRACE', httpStatus: 400, details: null });
    expect(JSON.stringify(error)).not.toContain('15550001111');
  });

  it('treats an accepted send without an id as an ambiguous (5xx) outcome', async () => {
    fetchMock.mockResolvedValueOnce(json({ recipient_id: '222' }));
    const error = await sendText('111', TOKEN, '222', 'Hi').catch((e: unknown) => e) as MetaApiError;
    expect(error.httpStatus).toBe(502);
  });

  it('a throttle is a rejected intent that retries only with retryRejected', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { code: 4, message: 'Application request limit reached' } }, 429));
    const send = () => sendText('111', TOKEN, '222', 'Hi');
    const first = await dispatchOnce('acct', 'ig_send:1', send).catch((e: unknown) => e);
    expect(isMetaThrottle(first)).toBe(true);
    // A plain retry refuses (the intent is 'failed'); a throttle retry re-sends.
    await expect(dispatchOnce('acct', 'ig_send:1', send)).rejects.toThrow('reconciliation');
    fetchMock.mockResolvedValueOnce(json({ message_id: 'm2' }));
    await expect(dispatchOnce('acct', 'ig_send:1', send, { retryRejected: true })).resolves.toMatchObject({ messageId: 'm2' });
  });

  it('exchanges the code, then a long-lived token, and reads /me', async () => {
    const config = { appId: '123', appSecret: 'test-only-secret', redirectUri: 'https://app.example.test/api/instagram/callback' };
    fetchMock.mockResolvedValueOnce(json({ data: [{ access_token: 'short', user_id: 17841400000000000, permissions: 'instagram_business_basic,instagram_business_manage_messages' }] }));
    await expect(exchangeCode(config, 'CODE#_')).resolves.toEqual({
      accessToken: 'short', userId: '17841400000000000', scopes: ['instagram_business_basic', 'instagram_business_manage_messages'],
    });
    const exchange = call(0);
    expect(exchange.url.href).toBe('https://api.instagram.com/oauth/access_token');
    expect(new URLSearchParams(exchange.init.body as string).get('code')).toBe('CODE');

    fetchMock.mockResolvedValueOnce(json({ access_token: 'long', expires_in: 5184000 }));
    await expect(exchangeLongLived(config, 'short')).resolves.toEqual({ accessToken: 'long', expiresInSeconds: 5184000 });
    expect(call(1).url.searchParams.get('grant_type')).toBe('ig_exchange_token');

    fetchMock.mockResolvedValueOnce(json({ access_token: 'long2', expires_in: 5184000 }));
    await refreshToken('long');
    expect(call(2).url.pathname).toBe('/refresh_access_token');

    fetchMock.mockResolvedValueOnce(json({ user_id: '17841400000000000', username: 'shop', name: 'Shop' }));
    await expect(getMe('long')).resolves.toEqual({ userId: '17841400000000000', username: 'shop', name: 'Shop' });
    expect(call(3).headers.Authorization).toBe('Bearer long');
  });

  it('subscribes without message_edit when Meta does not take that field, and for no other refusal (A04)', async () => {
    const refusal = (code: number) => json({ error: { message: 'x', code } }, 400);
    fetchMock.mockResolvedValueOnce(refusal(100)).mockResolvedValueOnce(json({ success: true }));
    await subscribe('111', TOKEN, ['messages', 'message_edit']);
    expect(call(1).url.searchParams.get('subscribed_fields')).toBe('messages');
    fetchMock.mockReset().mockResolvedValue(refusal(100));
    await expect(subscribe('111', TOKEN, ['messages'])).rejects.toMatchObject({ code: 100 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset().mockResolvedValue(refusal(190));
    await expect(subscribe('111', TOKEN, ['messages', 'message_edit'])).rejects.toMatchObject({ code: 190 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('subscribes without messaging_referral when Meta refuses it in any clear way, so messages never stop (A06)', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = (status: number, body: unknown) => () => Promise.resolve(json(body, status));
    const refused = (code: number, status = 400) => answer(status, { error: { message: 'secret detail', code } });
    const done = answer(200, { success: true });
    const all = ['messages', 'messaging_postbacks', 'message_edit', 'messaging_referral'] as const;
    /** What was asked for, call by call. */
    const asked = async (fields: readonly (typeof all)[number][], ...answers: (() => Promise<Response>)[]) => {
      fetchMock.mockReset();
      log.mockClear();
      for (const one of answers) fetchMock.mockImplementationOnce(one);
      const error = await subscribe('111', TOKEN, [...fields]).then(() => null, (e: unknown) => e);
      return { error, lists: fetchMock.mock.calls.map((_, i) => call(i).url.searchParams.get('subscribed_fields')), log: log.mock.calls.flat() };
    };
    const plain = 'messages,messaging_postbacks', withRef = [...all].filter((field) => field !== 'message_edit');
    expect(await asked(all, done)).toEqual({ error: null, lists: [all.join(',')], log: [] });
    for (const no of [refused(100), refused(3), refused(10, 403), refused(200, 403), answer(200, { success: false }), answer(200, {})])
      expect(await asked(withRef, no, done)).toEqual({ error: null, lists: [`${plain},messaging_referral`, plain], log: ['[instagram] messaging_referral subscription refused'] });
    // One refused field does not cost the other one.
    expect(await asked(all, refused(100), done)).toEqual({ error: null, lists: [all.join(','), `${plain},message_edit`], log: ['[instagram] messaging_referral subscription refused'] });
    expect(await asked(all, refused(100), refused(100), done)).toMatchObject({ error: null, lists: [all.join(','), `${plain},message_edit`, `${plain},messaging_referral`], log: ['[instagram] message_edit subscription refused'] });
    expect(await asked(all, refused(100), refused(100), refused(100), done)).toMatchObject({ error: null, log: ['[instagram] messaging_referral and message_edit subscription refused'] });
    // The plain list is refused too: that is the answer, as before.
    expect(await asked(withRef, refused(3), refused(3))).toMatchObject({ error: { code: 3 }, lists: [`${plain},messaging_referral`, plain], log: [] });
    // A dead token, "too many calls", an error at Meta or no answer say nothing about the field: the old list stays, and the job decides.
    for (const no of [refused(190), refused(4), refused(1, 500), answer(429, {}), () => Promise.reject(new TypeError('socket hang up'))]) {
      const result = await asked(withRef, no, done);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.lists).toHaveLength(1);
    }
    log.mockRestore();
  });

  it('subscribes the chosen fields and builds the authorize URL with the DM (and comment) scopes', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await subscribe('111', TOKEN, ['messages', 'messaging_postbacks', 'comments']);
    expect(call().url.searchParams.get('subscribed_fields')).toBe('messages,messaging_postbacks,comments');
    const url = new URL(buildAuthorizeUrl({ appId: '123', redirectUri: 'https://app.example.test/cb' }, { state: 'a'.repeat(32), comments: true }));
    expect(url.origin + url.pathname).toBe('https://www.instagram.com/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments');
    expect(() => buildAuthorizeUrl({ appId: '123', redirectUri: 'https://x' }, { state: 'bad state' })).toThrow(InstagramGraphInputError);
  });

  it('checks quick replies against the limits', () => {
    expect(quickRepliesFit([{ title: 'Yes', payload: 'y' }])).toBe(true);
    expect(quickRepliesFit([])).toBe(false);
    expect(quickRepliesFit([{ title: 'x'.repeat(21), payload: 'y' }])).toBe(false);
  });
});

describe('account insights (v2.4-h)', () => {
  const CFG = { appId: '123', redirectUri: 'https://app.example.test/cb' };

  it('builds /{id}/insights with the given params, the token only in the Authorization header', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [{ name: 'reach', values: [] }] }));
    const data = await getAccountInsights('17841400000000001', TOKEN, {
      metrics: ['reach', 'follower_count'], period: 'day', metricType: 'time_series', since: 1_766_000_000, until: 1_766_259_200,
    });
    expect(data).toEqual([{ name: 'reach', values: [] }]);
    const { url, headers } = call();
    expect(url.pathname).toBe(`/${INSTAGRAM_GRAPH_VERSION}/17841400000000001/insights`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      metric: 'reach,follower_count', period: 'day', metric_type: 'time_series', since: '1766000000', until: '1766259200',
    });
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(url.toString()).not.toContain(TOKEN);
    fetchMock.mockResolvedValueOnce(json({ data: [] }));
    await getAccountInsights('1', TOKEN, { metrics: ['follower_demographics'], period: 'lifetime', metricType: 'total_value', timeframe: 'this_month', breakdown: 'city' });
    expect(Object.fromEntries(call(1).url.searchParams)).toEqual({
      metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: 'city', timeframe: 'this_month',
    });
  });

  it('refuses an unknown metric, a non-integer since or a bad id before any fetch', async () => {
    for (const q of [
      { metrics: ['online_followers'], period: 'lifetime' as const },
      { metrics: [], period: 'day' as const },
      { metrics: ['reach'], period: 'day' as const, since: 1.5 },
      { metrics: ['reach'], period: 'day' as const, until: -1 },
    ]) await expect(getAccountInsights('1', TOKEN, q)).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(getAccountInsights('../me', TOKEN, { metrics: ['reach'], period: 'day' })).rejects.toBeInstanceOf(InstagramGraphInputError);
    await expect(getFollowersCount('me?x', TOKEN)).rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads followers_count as a non-negative integer, else null', async () => {
    fetchMock.mockResolvedValueOnce(json({ followers_count: 250, id: '1' }));
    expect(await getFollowersCount('1', TOKEN)).toBe(250);
    expect(call().url.searchParams.get('fields')).toBe('followers_count');
    expect(call().url.toString()).not.toContain(TOKEN);
    for (const body of [{ id: '1' }, { followers_count: -3 }, { followers_count: '12' }, { followers_count: 1.5 }]) {
      fetchMock.mockResolvedValueOnce(json(body));
      expect(await getFollowersCount('1', TOKEN)).toBeNull();
    }
  });

  it('asks for instagram_business_manage_insights only with insights: true; otherwise the URL is as before', () => {
    const before = buildAuthorizeUrl(CFG, { state: 'a'.repeat(32), comments: true });
    expect(buildAuthorizeUrl(CFG, { state: 'a'.repeat(32), comments: true, insights: false })).toBe(before);
    expect(before).toBe('https://www.instagram.com/oauth/authorize?client_id=123&redirect_uri=https%3A%2F%2Fapp.example.test%2Fcb'
      + '&response_type=code&scope=instagram_business_basic%2Cinstagram_business_manage_messages%2Cinstagram_business_manage_comments'
      + `&state=${'a'.repeat(32)}`);
    const on = new URL(buildAuthorizeUrl(CFG, { state: 'a'.repeat(32), insights: true }));
    expect(on.searchParams.get('scope')).toBe('instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_insights');
  });

  it('asks for instagram_business_content_publish only with publish: true (v3.3-d)', () => {
    const state = 'a'.repeat(32);
    expect(buildAuthorizeUrl(CFG, { state, publish: false })).toBe(buildAuthorizeUrl(CFG, { state }));
    expect(new URL(buildAuthorizeUrl(CFG, { state, publish: true })).searchParams.get('scope'))
      .toBe('instagram_business_basic,instagram_business_manage_messages,instagram_business_content_publish');
  });
});

// v1.2-w4: the chat frame's visitor API calls.
import { describe, expect, it, vi } from 'vitest';
import { createApi, newClientMessageId, parseServerMessages, retryAfterMs } from './api-client';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const TOKEN = `wv_${'A'.repeat(43)}`;
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('createApi', () => {
  it('sends the bearer header only when a token exists, and never credentials', async () => {
    const fetcher = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () => reply(200, { messages: [] }));
    let token: string | null = null;
    const api = createApi(KEY, () => token, fetcher);
    await api.messages(null);
    let init = fetcher.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.credentials).toBe('omit');
    token = TOKEN;
    await api.messages('00000000-0000-4000-8000-00000000000a');
    init = fetcher.mock.calls[1][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(fetcher.mock.calls[1][0]).toBe(`/api/public/webchat/${KEY}/messages?after=00000000-0000-4000-8000-00000000000a`);
  });

  it('posts JSON bodies and reads codes and Retry-After', async () => {
    const fetcher = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () => reply(503, { code: 'busy' }, { 'Retry-After': '2' }));
    const result = await createApi(KEY, () => TOKEN, fetcher).send({ text: 'hi', client_message_id: 'id', website: '' });
    expect(result).toMatchObject({ ok: false, status: 503, code: 'busy', retryAfterMs: 2000 });
    const init = fetcher.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ text: 'hi', client_message_id: 'id', website: '' });
  });

  it('turns a network error into status 0 without throwing', async () => {
    const result = await createApi(KEY, () => null, async () => { throw new TypeError('offline'); }).read();
    expect(result).toEqual({ ok: false, status: 0, code: 'network', retryAfterMs: null, body: null });
  });
});

describe('helpers', () => {
  it('parses Retry-After seconds and caps them', () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
    expect(retryAfterMs('9999')).toBe(120_000);
  });

  it('makes v4 UUIDs without randomUUID', () => {
    const id = newClientMessageId({ getRandomValues: <T extends ArrayBufferView | null>(a: T) => a } as Crypto);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('keeps only well-formed message rows', () => {
    expect(parseServerMessages({ messages: [{ id: 'a', from: 'team', text: 't', at: 'x' }, { id: 1 }, { id: 'b', from: 'bot', text: '', at: '' }] }))
      .toEqual([{ id: 'a', from: 'team', text: 't', at: 'x' }]);
    expect(parseServerMessages(null)).toEqual([]);
  });
});

describe('v1.2-w5', () => {
  it('posts details as JSON and a file as the raw body with its encoded name', async () => {
    const fetcher = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () => reply(201, { id: 'm1' }));
    const api = createApi(KEY, () => TOKEN, fetcher);
    await api.details({ name: 'A' });
    expect(fetcher.mock.calls[0][0]).toBe(`/api/public/webchat/${KEY}/details`);
    expect(fetcher.mock.calls[0][1]?.body).toBe('{"name":"A"}');
    const file = new File(['x'], 'my photo.png', { type: 'image/png' });
    await api.upload(file, '00000000-0000-4000-8000-00000000000a');
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toBe(`/api/public/webchat/${KEY}/uploads?client_message_id=00000000-0000-4000-8000-00000000000a`);
    expect(init?.body).toBe(file);
    expect(init?.headers).toMatchObject({ 'X-File-Name': 'my%20photo.png', Authorization: `Bearer ${TOKEN}` });
  });

  it('keeps a well-formed file and drops a malformed one, not its row', () => {
    const url = `https://app.test/api/public/webchat/${KEY}/media/33333333-3333-4333-8333-333333333333?e=1&s=x`;
    const row = { id: 'a', from: 'team', text: 'x', at: '1' };
    expect(parseServerMessages({ messages: [{ ...row, file: { url, name: 'a.pdf', mime: 'application/pdf' } }, { ...row, file: { url: 'javascript:1', name: 'a', mime: 'b' } }] }))
      .toEqual([{ ...row, file: { url, name: 'a.pdf', mime: 'application/pdf' } }, row]);
  });
});

describe('[v1.5-i] parseServerMessages chips', () => {
  it('keeps at most four short strings and drops anything else', () => {
    const row = { id: 'a', from: 'team', text: 'x', at: '1' };
    expect(parseServerMessages({ messages: [{ ...row, chips: ['Yes', 'No'] }] })).toEqual([{ ...row, chips: ['Yes', 'No'] }]);
    for (const chips of [['a', 'b', 'c', 'd', 'e'], ['x'.repeat(41)], [''], [1], 'Yes', {}]) {
      expect(parseServerMessages({ messages: [{ ...row, chips }] })).toEqual([row]);
    }
  });
});

describe('[v1.5-j] parseServerMessages ai', () => {
  it('keeps ai only when it is exactly true', () => {
    const row = { id: 'a', from: 'team', text: 'x', at: '1' };
    expect(parseServerMessages({ messages: [{ ...row, ai: true }] })).toEqual([{ ...row, ai: true }]);
    for (const ai of [false, 'true', 1, {}]) expect(parseServerMessages({ messages: [{ ...row, ai }] })).toEqual([row]);
  });
});

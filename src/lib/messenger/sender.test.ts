// The Send API call and what Meta's refusals mean (v2.3-f): fetch is stubbed. The checks with a database: composer-send.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { sendMessage } from './graph';
import { messengerRefusal, quotableMid } from './sender';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const body = () => JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
beforeEach(() => { fetchMock.mockReset().mockImplementation(async () => json({ recipient_id: '77', message_id: 'm_1' })); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('sendMessage', () => {
  it('answers in the window with RESPONSE, the token only in the header', async () => {
    expect(await sendMessage('55', 'page-token', '77', { text: 'Hello' }, { humanAgentTag: false, replyToMid: 'm_0' })).toEqual({ messageId: 'm_1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.0\/55\/messages$/);
    expect((init as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer page-token');
    expect(body()).toEqual({ recipient: { id: '77' }, messaging_type: 'RESPONSE', reply_to: { mid: 'm_0' }, message: { text: 'Hello' } });
  });

  it('uses the Human Agent tag and no other, and sends a file by its address', async () => {
    await sendMessage('55', 't', '77', { type: 'file', url: 'https://files.example.test/a.pdf' }, { humanAgentTag: true });
    expect(body()).toEqual({ recipient: { id: '77' }, messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT',
      message: { attachment: { type: 'file', payload: { url: 'https://files.example.test/a.pdf' } } } });
  });

  it('an answer without a message id is unclear, and an error keeps the codes only', async () => {
    fetchMock.mockImplementationOnce(async () => json({ recipient_id: '77' }));
    await expect(sendMessage('55', 't', '77', { text: 'x' }, { humanAgentTag: false })).rejects.toMatchObject({ httpStatus: 502 });
    fetchMock.mockImplementationOnce(async () => json({ error: { code: 551, message: 'private words' } }, 400));
    const error = await sendMessage('55', 't', '77', { text: 'x' }, { humanAgentTag: false }).catch((e) => e);
    expect(error).toMatchObject({ code: 551, httpStatus: 400 });
    expect(JSON.stringify(error) + error.message).not.toContain('private');
  });

  it('staging sends only to a listed person', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', 'msgr:78,ig:77');
    await expect(sendMessage('55', 't', '77', { text: 'x' }, { humanAgentTag: false })).rejects.toMatchObject({ name: 'StagingSendRefusedError' });
    expect(fetchMock).not.toHaveBeenCalled();
    await sendMessage('55', 't', '78', { text: 'x' }, { humanAgentTag: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it.each([
  [190, 460, 'messenger_token_invalid'], [200, null, 'messenger_permission_missing'], [200, 2018028, 'recipient_unavailable'], [10, 1404170, 'messenger_permission_missing'], [10, null, 'messenger_permission_missing'],
  [10, 2018278, 'messenger_window_closed'], [10, 2534022, 'messenger_window_closed'], [10, 2018300, 'meta_error'], [10, 1893063, 'meta_error'], [200, 2018021, 'meta_error'],
  [551, null, 'recipient_unavailable'], [200, 1545041, 'recipient_unavailable'], [10, 2018108, 'recipient_unavailable'], [100, 2018001, 'recipient_unavailable'],
  [100, 2018008, 'media_refused'], [100, 2018047, 'media_refused'], [100, null, 'meta_error'], [613, null, 'rate_limited'], [80006, null, 'rate_limited'],
] as const)('Meta %s:%s is %s', (code, subcode, expected) => {
  expect(messengerRefusal(new MetaApiError('x', { code, subcode, httpStatus: 400 }))).toBe(expected);
});

it('quotes by the mid Meta knows', () => {
  expect(['m_a', 'm_a#2', 'msgrpb:00ff', '', null, 'with space'].map(quotableMid)).toEqual(['m_a', 'm_a', undefined, undefined, undefined, undefined]);
});

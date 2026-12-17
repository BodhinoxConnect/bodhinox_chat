import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WHATSAPP_GRAPH_BASE } from '@/lib/whatsapp/graph-version';
import { sendWhatsAppCode } from './whatsapp-otp';

const PHONE = '919800000001', CODE = '493817', TOKEN = 'system-token-secret';
const fetchMock = vi.fn();
let logged: string[];
const answers = (status: number, body: unknown) =>
  fetchMock.mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('SYSTEM_WHATSAPP_PHONE_NUMBER_ID', '106540352242922');
  vi.stubEnv('SYSTEM_WHATSAPP_TOKEN', TOKEN);
  vi.stubEnv('SYSTEM_WHATSAPP_OTP_TEMPLATE', 'login_code');
  logged = [];
  for (const level of ['error', 'warn', 'log', 'info'] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => JSON.stringify(a)).join(' ')); });
});
afterEach(() => {
  const text = logged.join('\n');
  for (const secret of [PHONE, CODE, TOKEN]) expect(text).not.toContain(secret);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('one sign-in code on WhatsApp (v1.4-r)', () => {
  it('sends the copy-code authentication template, with the code in the text and on the button', async () => {
    answers(200, { messages: [{ id: 'wamid.1', message_status: 'accepted' }] });
    expect(await sendWhatsAppCode(PHONE, CODE)).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/messages`);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: PHONE, type: 'template',
      template: { name: 'login_code', language: { code: 'en' }, components: [
        { type: 'body', parameters: [{ type: 'text', text: CODE }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: CODE }] },
      ] },
    });
  });
  it.each([
    ['sent', 200, { messages: [{ id: 'wamid.2' }] }],
    ['refused', 400, { error: { code: 132001, message: `no template for ${PHONE}` } }],
    ['refused', 401, { error: { code: 190, message: TOKEN } }],
    ['unclear', 500, { error: { code: 131000 } }],
    ['unclear', 200, { messages: [] }],
    ['unclear', 200, 'not json'],
    ['unclear', 200, { messages: [{ id: 'wamid.3', message_status: 'held_for_quality_assessment' }] }],
    ['unclear', 200, { messages: [{ id: 'wamid.4', message_status: 'paused' }] }],
  ])('%s for HTTP %i, asked once', async (outcome, status, body) => {
    answers(status, body);
    expect(await sendWhatsAppCode(PHONE, CODE)).toBe(outcome);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (status === 400) expect(logged.join()).toContain('132001');
  });
  it('is unclear after a timeout or a network error, and asks once', async () => {
    for (const error of [new DOMException('timed out', 'TimeoutError'), new TypeError(`fetch failed ${PHONE}`)]) {
      fetchMock.mockReset().mockRejectedValue(error);
      expect(await sendWhatsAppCode(PHONE, CODE)).toBe('unclear');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
  it('staging sends only to listed numbers', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '+919811111111');
    answers(200, { messages: [{ id: 'wamid.5' }] });
    expect(await sendWhatsAppCode(PHONE, CODE)).toBe('refused');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await sendWhatsAppCode('919811111111', CODE)).toBe('sent');
  });
});

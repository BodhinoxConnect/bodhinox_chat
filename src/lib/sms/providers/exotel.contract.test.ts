// The Exotel adapter against a local HTTP server standing in for the real service. Only the dialling is replaced (safeFetch refuses local
// addresses by design); request, answer and timeout are real HTTP.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ port: 0, urls: [] as string[], timeouts: [] as number[] }));
vi.mock('@/lib/webhooks/safe-fetch', () => ({
  safeFetch: async (url: string, init: { method: string; headers: Record<string, string>; body?: string }, options: { timeoutMs: number }) => {
    h.urls.push(url); h.timeouts.push(options.timeoutMs);
    try {
      const answer = await fetch(url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${h.port}`), { method: init.method, body: init.body, signal: AbortSignal.timeout(2_000),
        headers: Object.fromEntries(Object.entries(init.headers).filter(([k]) => k !== 'Content-Length')) });
      return { ok: true, status: answer.status, contentType: '', body: await answer.text() };
    } catch (error) { return { ok: false, error: (error as Error).name === 'TimeoutError' ? 'timeout' : 'network' }; }
  },
}));
import { SmsRefusedError } from '../errors';
import type { SmsOutgoing } from '../types';
import { exotel } from './exotel';

const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];
let reply: { status: number; body: string } | 'hang' | 'drop' = { status: 200, body: '' };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; }).on('end', () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (reply === 'hang') return;
    if (reply === 'drop') return void req.socket.destroy();
    res.writeHead(reply.status).end(reply.body);
  });
});
const key = { accountSid: 'acme1', region: 'in' as const, apiKey: 'keykeykey', apiToken: 'tokentoken' };
const sms: SmsOutgoing = { to: '919876543210', text: 'Order 42 & नमस्ते', unicode: true, header: 'BODHNX', entityId: '1234567890123', templateId: '1107160000000012345',
  category: 'service_implicit', reportUrl: 'https://app.test/r?m=1&s=2', reference: 'ref-1' };
const message = (fields: Record<string, unknown>) => JSON.stringify({ SMSMessage: { Sid: 'abc123', ...fields } });
const outcome = async () => { try { return await exotel.send(key, sms); } catch (error) { return error instanceof SmsRefusedError ? `refused:${error.code}:${error.providerCode}` : 'unclear'; } };

beforeAll(async () => { await new Promise<void>((done) => server.listen(0, '127.0.0.1', done)); h.port = (server.address() as AddressInfo).port; });
beforeEach(() => { seen.length = 0; h.urls.length = 0; });
afterAll(() => { server.closeAllConnections(); server.close(); });

describe('Exotel adapter', () => {
  it('sends the exact text with both DLT ids and our report address, to the host of the region', async () => {
    reply = { status: 200, body: message({ Status: 'queued', DetailedStatusCode: 21010 }) };
    expect(await outcome()).toEqual({ providerMessageId: 'abc123', providerCode: '21010' });
    expect(h.urls[0]).toBe('https://api.in.exotel.com/v1/Accounts/acme1/Sms/send.json');
    expect(h.timeouts[0]).toBe(15_000);
    expect(seen[0]).toMatchObject({ method: 'POST', auth: `Basic ${Buffer.from('keykeykey:tokentoken').toString('base64')}` });
    expect(Object.fromEntries(new URLSearchParams(seen[0].body))).toEqual({ From: 'BODHNX', To: '+919876543210', Body: sms.text, EncodingType: 'unicode',
      DltEntityId: sms.entityId, DltTemplateId: sms.templateId, SmsType: 'transactional', StatusCallback: sms.reportUrl, CustomField: 'ref-1' });
  });
  it.each<[string, typeof reply, string]>([
    ['400', { status: 400, body: JSON.stringify({ RestException: { Status: 400, Code: 40206 } }) }, 'refused:sender_not_registered:40206'],
    ['400 unreadable', { status: 400, body: '<x>' }, 'refused:rejected:400'], ['401', { status: 401, body: '{}' }, 'refused:key_invalid:401'],
    ['403 without a code', { status: 403, body: '{}' }, 'refused:account_not_ready:403'], ['403 with a new code', { status: 403, body: JSON.stringify({ RestException: { Code: 99999 } }) }, 'refused:account_not_ready:99999'],
    ['403 no balance', { status: 403, body: JSON.stringify({ RestException: { Code: 40001 } }) }, 'refused:no_balance:40001'],
    ['429', { status: 429, body: '{}' }, 'refused:rate_limited:429'], ['429 too many', { status: 429, body: JSON.stringify({ RestException: { Code: 40402 } }) }, 'refused:rate_limited:40402'],
    ['429 trial limit', { status: 429, body: JSON.stringify({ RestException: { Code: 40404 } }) }, 'refused:account_not_ready:40404'],
    ['503 throttled: not proven unsent', { status: 503, body: JSON.stringify({ RestException: { Code: 40405 } }) }, 'unclear'],
    ['503 with another code', { status: 503, body: JSON.stringify({ RestException: { Code: 40100 } }) }, 'unclear'],
    ['500 with the throttle code', { status: 500, body: JSON.stringify({ RestException: { Code: 40405 } }) }, 'unclear'], ['200 already failed', { status: 200, body: message({ Status: 'failed-dnd', DetailedStatusCode: 23005 }) }, 'refused:do_not_disturb:23005'],
    ['408', { status: 408, body: '{}' }, 'unclear'], ['500', { status: 500, body: '{}' }, 'unclear'], ['503', { status: 503, body: '' }, 'unclear'], ['302', { status: 302, body: '' }, 'unclear'],
    ['200 unreadable', { status: 200, body: '<?xml' }, 'unclear'], ['200 without an id', { status: 200, body: '{"SMSMessage":{}}' }, 'unclear'], ['timeout', 'hang', 'unclear'], ['dropped', 'drop', 'unclear'],
  ])('%s', async (_name, answer, expected) => { reply = answer; expect(await outcome()).toBe(expected); expect(seen.filter((r) => r.method === 'POST')).toHaveLength(1); });
  it('checks a key without sending anything', async () => {
    for (const [status, expected] of [[200, 'ok'], [401, 'invalid_key'], [403, 'account_refused'], [503, 'unreachable'], [404, 'unexpected_answer']] as const) {
      reply = { status, body: '{}' };
      expect(await exotel.check(key)).toBe(expected);
    }
    expect(seen.every((r) => r.method === 'GET')).toBe(true);
  });
  it('reads a report: 20006 is the operator, not the phone; an unknown one is not guessed', () => {
    const read = (fields: Record<string, unknown>) => exotel.readReport({ SmsSid: 'abc123', ...fields });
    expect(read({ Status: 'sent', DetailedStatusCode: '20005' })).toMatchObject({ state: 'delivered' });
    expect(read({ Status: 'sent', DetailedStatusCode: 20006 })).toMatchObject({ state: 'accepted' });
    expect(read({ Status: 'failed', DetailedStatusCode: 23020 })).toMatchObject({ state: 'failed', reason: 'opted_out' });
    expect(read({ Status: 'failed', DetailedStatusCode: 24990 })).toMatchObject({ state: 'failed', reason: 'provider_failed' });
    // The values of Exotel's delivery report pages.
    expect(read({ Status: 'delivered', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20000' })).toMatchObject({ state: 'delivered' });
    expect(read({ Status: 'failed', DetailedStatus: 'FAILED_DND', DetailedStatusCode: '30004' })).toMatchObject({ state: 'failed', reason: 'do_not_disturb', providerCode: '30004' });
    // The number 30004 alone says nothing certain; the name beside it does.
    expect(read({ Status: 'failed', DetailedStatusCode: '30004' })).toMatchObject({ state: 'failed', reason: 'provider_failed' });
    expect(read({ Status: 'failed', DetailedStatus: 'FAILED_INVALID_NUMBER', DetailedStatusCode: '30004' })).toMatchObject({ state: 'failed', reason: 'invalid_number' });
    expect(read({ Status: 'delivered' })).toMatchObject({ state: 'delivered' });
    expect(read({ Status: 'delivered', DetailedStatusCode: '20006' })).toMatchObject({ state: 'accepted' });
    expect(read({ Status: 'delivered', DetailedStatus: 'DELIVERED_TO_OPERATOR' })).toMatchObject({ state: 'accepted' });
    expect(read({ Status: 'expired', DetailedStatus: 'EXPIRED' })).toMatchObject({ state: 'failed', reason: 'phone_unreachable' });
    expect(read({ Status: 'new-word' })).toBeNull();
    expect(exotel.readReport({ Status: 'sent' })).toBeNull();
  });
  it('reads one status back by id', async () => {
    reply = { status: 200, body: message({ Status: 'sent', DetailedStatusCode: 20005 }) };
    expect(await exotel.fetchStatus(key, 'abc123')).toMatchObject({ state: 'delivered' });
    reply = { status: 200, body: 'No matching results' };
    expect(await exotel.fetchStatus(key, 'abc123')).toBeNull();
  });
});

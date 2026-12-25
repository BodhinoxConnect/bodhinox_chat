import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { SafeFetchResult } from '@/lib/webhooks/safe-fetch';
import { WOO_CART_SIGNATURE_PREFIX } from './cart-config';
import { classifyCodAnswer, codAnswerBody, codAnswerUrl, signCodAnswer } from './cod-writeback';

const reply = (status: number, body: unknown): SafeFetchResult =>
  ({ ok: true, status, contentType: '', body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('writing a cash on delivery answer to WooCommerce (v1.4-d)', () => {
  it('signs with its own prefix, so no order or cart signature fits', () => {
    const body = '{"v":1}', hmac = (text: string) => createHmac('sha256', 'secret').update(text).digest('base64');
    expect(signCodAnswer(body, 'secret')).toBe(hmac(`bodhinox-cod-v1\n${body}`));
    expect([hmac(body), hmac(WOO_CART_SIGNATURE_PREFIX + body)]).not.toContain(signCodAnswer(body, 'secret'));
  });

  it('uses the address that needs no pretty permalinks, also for a shop in a folder', () => {
    expect(codAnswerUrl('https://shop.example.com/store')).toBe('https://shop.example.com/store/?rest_route=/bodhinox/v1/cod-answer');
  });

  it('says only which order, which answer and when it was given', () => {
    const now = new Date('2026-12-17T10:00:00Z'), answeredAt = new Date('2026-12-17T07:00:00.900Z');
    expect(JSON.parse(codAnswerBody({ orderId: '77', answer: 'declined', declinedStatus: 'on-hold', answeredAt, now })))
      .toEqual({ v: 1, type: 'cod_answer', sent_at: 1797501600, answered_at: 1797490800, order_id: '77', answer: 'declined', set_status: 'on-hold' });
    expect(JSON.parse(codAnswerBody({ orderId: '77', answer: 'confirmed', declinedStatus: 'on-hold', answeredAt: null, now }))).toMatchObject({ answered_at: null, set_status: null });
  });

  it('v3.1-f: asks for a cancel when nobody answered, and only there takes an old plugin as final', () => {
    const now = new Date('2026-12-17T10:00:00Z'), requested = new Date('2026-12-17T09:00:00Z');
    expect(JSON.parse(codAnswerBody({ orderId: '77', answer: 'unanswered', declinedStatus: null, answeredAt: requested, now })))
      .toEqual({ v: 1, type: 'cod_answer', sent_at: 1797501600, answered_at: 1797498000, order_id: '77', answer: 'unanswered', set_status: 'cancelled' });
    const refused = reply(400, { code: 'bodhinox_invalid' });
    expect(classifyCodAnswer(refused, { invalidIsFinal: true })).toEqual({ code: 'plugin_outdated', final: true });
    expect(classifyCodAnswer(refused)).toEqual({ code: 'store_bad_answer', final: false });
    expect(classifyCodAnswer(reply(400, '<html>'), { invalidIsFinal: true })).toEqual({ code: 'store_bad_answer', final: false });
  });

  it('knows a saved answer from every failure, and which failures are final', () => {
    expect(classifyCodAnswer(reply(200, { ok: true, result: 'already' }))).toBe('saved');
    expect(classifyCodAnswer(reply(200, { ok: true, result: 'saved', status_kept: false }))).toBe('saved');
    expect(classifyCodAnswer(reply(200, { ok: true, result: 'already', status_kept: true }))).toBe('status_kept');
    const retried: [SafeFetchResult, string][] = [
      [{ ok: false, error: 'network' }, 'store_unreachable'], [{ ok: false, error: 'timeout' }, 'store_unreachable'],
      [{ ok: false, error: 'too_large' }, 'store_unreachable'], [reply(503, ''), 'store_unreachable'], [reply(301, ''), 'store_redirected'],
      [reply(401, { code: 'bodhinox_unauthorized' }), 'signature_refused'], [reply(403, '<html>'), 'signature_refused'],
      [reply(404, { code: 'rest_no_route' }), 'plugin_missing'], [reply(404, '<html>'), 'store_bad_answer'],
      [reply(200, '<html>Maintenance</html>'), 'store_bad_answer'], [reply(200, 'null'), 'store_bad_answer'], [reply(400, { code: 'bodhinox_invalid' }), 'store_bad_answer'],
    ];
    for (const [result, code] of retried) expect(classifyCodAnswer(result)).toEqual({ code, final: false });
    expect(classifyCodAnswer(reply(404, { code: 'bodhinox_order_not_found' }))).toEqual({ code: 'order_not_found', final: true });
    for (const error of ['blocked', 'invalid_url'] as const) expect(classifyCodAnswer({ ok: false, error })).toEqual({ code: 'store_blocked', final: true });
  });
});

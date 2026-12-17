import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * True when `header` (X-Wacrm-Signature: t=<unix seconds>,v1=<hex>) is HMAC-SHA256 of `${t}.${rawBody}` with the
 * subscription's secret and at most `toleranceSeconds` old.
 */
export function verify(secret: unknown, header: unknown, rawBody: string | Buffer, nowSeconds = Date.now() / 1000, toleranceSeconds = 300): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(String(header).trim());
  if (typeof secret !== 'string' || !secret || !match || Math.abs(nowSeconds - Number(match[1])) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

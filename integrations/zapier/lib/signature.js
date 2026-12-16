'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');

/**
 * True when `header` (X-Wacrm-Signature: t=<unix seconds>,v1=<hex>) is HMAC-SHA256 of `${t}.${rawBody}` with the
 * subscription's secret and at most `toleranceSeconds` old.
 */
const verify = (secret, header, rawBody, nowSeconds = Date.now() / 1000, toleranceSeconds = 300) => {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(String(header).trim());
  if (!secret || !match || Math.abs(nowSeconds - Number(match[1])) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
};

module.exports = { verify };

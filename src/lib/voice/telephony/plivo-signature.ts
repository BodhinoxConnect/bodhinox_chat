/**
 * Plivo's webhook signature, version 3 (ca1-d, design 3.5). Pure.
 *
 *   text     = <address> + "." + <parameters sorted by name, each name directly followed by its value> + "." + <nonce>
 *   expected = Base64( HMAC-SHA256( auth token, text ) )
 *
 * The address is the one configured at Plivo, query included, and must be our own constant: never anything of the
 * request. It must carry a query (ours is ?v=1): for an address without one, Plivo's own library puts a "?" before the
 * parameters and its documentation does not, so only an address with a query has one reading. The "." between address
 * and parameters is left out when there is no parameter, as the library does.
 *
 * A header can hold several signatures with commas, one per active auth token of the account, so a token rotation needs
 * no second secret here. X-Plivo-Signature-V3 is made with the token of the account or sub-account of the number,
 * X-Plivo-Signature-Ma-V3 always with the main account's; either may match ours.
 *
 * The signature has no time in it: a captured request stays valid. The receipt key and final call states answer that,
 * not this file.
 *
 * NOT VERIFIED against a real request: the documentation's own examples disagree on parameter names. One real signed
 * request must be recorded as a test example before the route is trusted.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PLIVO_SIGNATURE_HEADER = 'x-plivo-signature-v3';
export const PLIVO_MAIN_SIGNATURE_HEADER = 'x-plivo-signature-ma-v3';
export const PLIVO_NONCE_HEADER = 'x-plivo-signature-v3-nonce';

/** 1 to 128 visible characters. */
const NONCE = /^[\x21-\x7e]{1,128}$/;
/** Base64 of 32 bytes. */
const SIGNATURE = /^[A-Za-z0-9+/]{43}=$/;
/** More active tokens than an account can have; the rest of a longer header is not looked at. */
const MAX_SIGNATURES = 8;

/** The text Plivo signs. `params` must not hold a name twice. */
export function plivoSignedText(url: string, params: ReadonlyMap<string, string>, nonce: string): string {
  // The order of Plivo's library: plain code-unit order, capitals first.
  const names = [...params.keys()].sort();
  const joined = names.map((name) => name + params.get(name)).join('');
  return `${url}${names.length ? '.' : ''}${joined}.${nonce}`;
}

export function plivoSignatureV3(authToken: string, url: string, params: ReadonlyMap<string, string>, nonce: string): string {
  return createHmac('sha256', authToken).update(plivoSignedText(url, params, nonce), 'utf8').digest('base64');
}

/**
 * True when one signature of one header is ours. `headers` are the values of the two signature headers as they came
 * (null when absent). Compared in constant time.
 */
export function verifyPlivoSignature(input: {
  authToken: string; url: string; params: ReadonlyMap<string, string>; nonce: string | null; headers: readonly (string | null)[];
}): boolean {
  if (!input.authToken || input.nonce === null || !NONCE.test(input.nonce)) return false;
  const expected = Buffer.from(plivoSignatureV3(input.authToken, input.url, input.params, input.nonce), 'utf8');
  let match = false;
  for (const header of input.headers) {
    if (header === null || header.length > 1024) continue;
    for (const candidate of header.split(',', MAX_SIGNATURES)) {
      const given = candidate.trim();
      if (!SIGNATURE.test(given)) continue;
      // No early exit: every candidate costs the same.
      if (timingSafeEqual(Buffer.from(given, 'utf8'), expected)) match = true;
    }
  }
  return match;
}

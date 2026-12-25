import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { plivoSignatureV3, plivoSignedText, verifyPlivoSignature } from './plivo-signature';

// Not a real token: no test in this repository holds one.
const TOKEN = 'test-plivo-token-000000000000000000000000';
const URL_ = 'https://app.example.test/api/voice/hooks/plivo?v=1';
const NONCE = 'kjsdhfsd87sd7yisud2';
const params = (entries: Record<string, string>) => new Map(Object.entries(entries));
const HANGUP = params({ To: '+15555555555', From: '+15551111111', CallUUID: '4vbcpem8-0u46-x1ha-9af1-438vc92bf374', Event: 'Hangup' });

const verify = (change: Partial<Parameters<typeof verifyPlivoSignature>[0]> = {}) => verifyPlivoSignature({
  authToken: TOKEN, url: URL_, params: HANGUP, nonce: NONCE, headers: [plivoSignatureV3(TOKEN, URL_, HANGUP, NONCE), null], ...change,
});

describe('plivoSignedText', () => {
  it('follows the rule of the documentation: address, dot, parameters sorted by name with name and value joined, dot, nonce', () => {
    // The example of Plivo's signature page, with its own address and nonce.
    const documented = params({ Digits: '1234', To: '+15555555555', From: '+15551111111', CallUUID: '4vbcpem8-0u46-x1ha-9af1-438vc92bf374' });
    expect(plivoSignedText('https://example.com/abcd?foo=bar', documented, NONCE)).toBe(
      'https://example.com/abcd?foo=bar.CallUUID4vbcpem8-0u46-x1ha-9af1-438vc92bf374Digits1234From+15551111111To+15555555555.kjsdhfsd87sd7yisud2');
  });

  it('does not depend on the order the parameters came in', () => {
    const reversed = new Map([...HANGUP].reverse());
    expect(plivoSignedText(URL_, reversed, NONCE)).toBe(plivoSignedText(URL_, HANGUP, NONCE));
  });

  it('sorts capitals before small letters, as Plivo does', () => {
    expect(plivoSignedText(URL_, params({ b: '1', B: '2', a: '3' }), 'n')).toBe(`${URL_}.B2a3b1.n`);
  });

  it('puts no dot after the address when there is no parameter', () => {
    expect(plivoSignedText(URL_, new Map(), 'n')).toBe(`${URL_}.n`);
  });
});

describe('plivoSignatureV3', () => {
  it('is the Base64 HMAC-SHA256 of the signed text with the auth token', () => {
    const expected = createHmac('sha256', TOKEN).update(plivoSignedText(URL_, HANGUP, NONCE)).digest('base64');
    expect(plivoSignatureV3(TOKEN, URL_, HANGUP, NONCE)).toBe(expected);
    expect(expected).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('signs text outside ASCII as UTF-8', () => {
    const named = params({ CallerName: 'रमेश 📞', CallUUID: 'abcdefgh' });
    const expected = createHmac('sha256', TOKEN).update(Buffer.from(`${URL_}.CallUUIDabcdefghCallerNameरमेश 📞.${NONCE}`, 'utf8')).digest('base64');
    expect(plivoSignatureV3(TOKEN, URL_, named, NONCE)).toBe(expected);
    expect(verify({ params: named, headers: [expected] })).toBe(true);
  });
});

describe('verifyPlivoSignature', () => {
  it('accepts the right signature', () => {
    expect(verify()).toBe(true);
  });

  it.each([
    ['a changed value', { params: params({ ...Object.fromEntries(HANGUP), To: '+15555555556' }) }],
    ['a changed name', { params: params({ ...Object.fromEntries([...HANGUP].filter(([k]) => k !== 'To')), to: '+15555555555' }) }],
    ['an added parameter', { params: params({ ...Object.fromEntries(HANGUP), Extra: '1' }) }],
    ['a removed parameter', { params: params(Object.fromEntries([...HANGUP].filter(([k]) => k !== 'Event'))) }],
    ['a changed nonce', { nonce: `${NONCE}x` }],
    ['another address', { url: 'https://evil.example.test/api/voice/hooks/plivo?v=1' }],
    ['the address without its query', { url: 'https://app.example.test/api/voice/hooks/plivo' }],
    ['another token', { authToken: `${TOKEN}x` }],
  ])('refuses %s', (_name, change) => {
    expect(verify(change)).toBe(false);
  });

  it('refuses a value moved from one parameter to the next only when the text changes', () => {
    // Name and value are joined without a separator, so ("a","bc") and ("ab","c") sign the same text. Plivo's rule, not ours:
    // the route therefore takes meaning only from fixed parameter names.
    expect(plivoSignedText(URL_, params({ a: 'bc' }), 'n')).toBe(plivoSignedText(URL_, params({ ab: 'c' }), 'n'));
  });

  it('accepts any signature of a comma list, in either header', () => {
    const good = plivoSignatureV3(TOKEN, URL_, HANGUP, NONCE);
    const other = plivoSignatureV3('another-token', URL_, HANGUP, NONCE);
    expect(verify({ headers: [`${other},${good}`, null] })).toBe(true);
    expect(verify({ headers: [`${other}, ${good}`, null] })).toBe(true);
    expect(verify({ headers: [other, `${other},${good}`] })).toBe(true);
    expect(verify({ headers: [`${other},${other}`, other] })).toBe(false);
  });

  it('accepts the main-account header alone', () => {
    expect(verify({ headers: [null, plivoSignatureV3(TOKEN, URL_, HANGUP, NONCE)] })).toBe(true);
  });

  it.each([
    ['no header', [null, null]],
    ['an empty header', ['', '']],
    ['only commas', [',,,', null]],
    ['a signature that is not Base64 of 32 bytes', ['abc', 'x'.repeat(44)]],
    ['a header that is too long', [`${'A'.repeat(1100)},`, null]],
  ])('refuses %s', (_name, headers) => {
    expect(verify({ headers })).toBe(false);
  });

  it('looks at no more than eight signatures of a header', () => {
    const good = plivoSignatureV3(TOKEN, URL_, HANGUP, NONCE);
    const other = plivoSignatureV3('another-token', URL_, HANGUP, NONCE);
    expect(verify({ headers: [[...Array(7).fill(other), good].join(','), null] })).toBe(true);
    expect(verify({ headers: [[...Array(8).fill(other), good].join(','), null] })).toBe(false);
  });

  it.each([
    ['a missing nonce', null], ['an empty nonce', ''], ['a nonce with a space', 'a b'], ['a nonce with a line break', 'a\nb'],
    ['a nonce of 129 characters', 'n'.repeat(129)], ['a nonce outside ASCII', 'नमस्ते'],
  ])('refuses %s, even with a signature made for it', (_name, nonce) => {
    const headers = [nonce === null ? plivoSignatureV3(TOKEN, URL_, HANGUP, '') : plivoSignatureV3(TOKEN, URL_, HANGUP, nonce)];
    expect(verify({ nonce, headers })).toBe(false);
  });

  it('refuses everything without a token', () => {
    expect(verify({ authToken: '', headers: [plivoSignatureV3('', URL_, HANGUP, NONCE)] })).toBe(false);
  });
});

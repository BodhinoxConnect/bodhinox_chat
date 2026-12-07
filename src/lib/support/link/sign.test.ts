import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { kidOf, linkConfig, signatureHeader, verifySignature } from './sign';

// The shared vectors of support-link/v1 (docs/support-link/test-vectors.json, a verbatim copy of the SOP
// app's docs/test-vectors.json). Both apps check every case.
interface Vectors {
  secret: string; next_secret: string; now: number; tolerance_seconds: number;
  kids: { secret: string; next_secret: string };
  envelopes: { kind: string; direction: string; raw_body: string; signature: string }[];
  signature_cases: { name: string; raw_body: string; header: string; now: number; expect: 'ok' | 'stale' | 'bad_signature' }[];
}
const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/support-link/test-vectors.json'), 'utf8')) as Vectors;
const keys = new Map([[kidOf(vectors.secret), vectors.secret], [kidOf(vectors.next_secret), vectors.next_secret]]);

describe('support-link/v1 test vectors', () => {
  it('derives the key ids', () => {
    expect(kidOf(vectors.secret)).toBe(vectors.kids.secret);
    expect(kidOf(vectors.next_secret)).toBe(vectors.kids.next_secret);
  });

  it.each(vectors.envelopes.map((e) => [e.kind, e] as const))('signs and verifies the %s envelope', (_kind, e) => {
    expect(signatureHeader(e.raw_body, vectors.secret, vectors.now)).toBe(e.signature);
    expect(verifySignature(e.signature, e.raw_body, keys, vectors.now)).toEqual({ ok: true, kid: vectors.kids.secret });
  });

  it.each(vectors.signature_cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const result = verifySignature(c.header, c.raw_body, keys, c.now, vectors.tolerance_seconds);
    expect(result.ok ? 'ok' : result.code).toBe(c.expect);
  });

  it('refuses a body re-serialised with other whitespace', () => {
    const e = vectors.envelopes[0];
    const reserialised = JSON.stringify(JSON.parse(e.raw_body), null, 1);
    expect(verifySignature(e.signature, reserialised, keys, vectors.now)).toEqual({ ok: false, code: 'bad_signature' });
  });

  it('refuses everything when only the other direction\'s secret is configured', () => {
    const e = vectors.envelopes[0];
    const other = new Map([[kidOf('another-secret-0000000000000000000000000000'), 'another-secret-0000000000000000000000000000']]);
    expect(verifySignature(e.signature, e.raw_body, other, vectors.now)).toEqual({ ok: false, code: 'bad_signature' });
  });
});

describe('linkConfig', () => {
  const secret = 'a'.repeat(64);
  it('is dark with no settings, and never throws', () => {
    expect(linkConfig({})).toMatchObject({ inbound: false, outbound: false, secretOut: null, supportUrl: null });
    expect(() => linkConfig({ SUPPORT_LINK_URL: 'not a url', SUPPORT_LINK_SECRET_IN: 'short' })).not.toThrow();
    expect(linkConfig({ SUPPORT_LINK_SECRET_IN: 'short' }).inbound).toBe(false);
  });
  it('turns each direction on with its own secret', () => {
    const cfg = linkConfig({ SUPPORT_LINK_SECRET_IN: secret, SUPPORT_LINK_SECRET_IN_NEXT: 'b'.repeat(64),
      SUPPORT_LINK_SECRET_OUT: 'c'.repeat(64), SUPPORT_LINK_URL: 'https://support.bodhinoxconnect.in/x' });
    expect(cfg.inbound).toBe(true);
    expect(cfg.outbound).toBe(true);
    expect(cfg.keysIn.size).toBe(2);
    expect(cfg.supportUrl).toBe('https://support.bodhinoxconnect.in');
  });
  it('needs the URL for outbound and refuses plain http to a remote host', () => {
    expect(linkConfig({ SUPPORT_LINK_SECRET_OUT: secret }).outbound).toBe(false);
    expect(linkConfig({ SUPPORT_LINK_SECRET_OUT: secret, SUPPORT_LINK_URL: 'http://support.example.com' }).outbound).toBe(false);
    expect(linkConfig({ SUPPORT_LINK_SECRET_OUT: secret, SUPPORT_LINK_URL: 'http://127.0.0.1:8110' }).outbound).toBe(true);
  });
  it('SUPPORT_LINK_ENABLED=false pauses both directions', () => {
    const cfg = linkConfig({ SUPPORT_LINK_ENABLED: 'false', SUPPORT_LINK_SECRET_IN: secret, SUPPORT_LINK_SECRET_OUT: secret,
      SUPPORT_LINK_URL: 'https://support.bodhinoxconnect.in' });
    expect(cfg).toMatchObject({ inbound: false, outbound: false });
  });
});

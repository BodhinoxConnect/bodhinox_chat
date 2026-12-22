// v3.1-a: what makes a per-person header link unusable, by its text and when it is opened.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', () => ({ safeFetch: h.fetch }));
import { MEDIA_HEADER_SPECS } from '@/lib/whatsapp/media-header-types';
import { checkPersonMediaLink, PERSON_MEDIA_MESSAGES, personMediaLinkProblem } from './person-media';

const APP = 'https://app.example.com';
const LINK = 'https://cdn.example.org/asha.png';

describe('personMediaLinkProblem', () => {
  it('names a missing link', () => {
    for (const raw of [undefined, '', '   ']) expect(personMediaLinkProblem(raw, APP)).toBe('missing');
  });

  it('refuses anything that is not a public https address, and the app itself', () => {
    for (const raw of [
      'cdn.example.org/a.png', '/api/media/object?bucket=b&key=k', 'http://cdn.example.org/a.png', 'ftp://cdn.example.org/a.png',
      'https://user:pw@cdn.example.org/a.png', 'https://10.0.0.1/a.png', 'https://127.0.0.1/a.png', 'https://167772161/a.png',
      'https://169.254.169.254/latest', 'https://[::1]/a.png', 'https://localhost/a.png', 'https://localhost./a.png', 'https://x.localhost/a.png',
      'https://printer.local/a.png', 'https://x.internal/a.png', `${APP}/api/media/object?bucket=b&key=k`, `https://cdn.example.org/${'a'.repeat(1024)}`,
    ]) expect(personMediaLinkProblem(raw, APP), raw).toBe('not_public');
  });

  it('takes a public https link', () => {
    for (const raw of [LINK, ` ${LINK}?v=2 `, 'https://8.8.8.8/a.png']) expect(personMediaLinkProblem(raw, APP), raw).toBeNull();
  });
});

describe('checkPersonMediaLink', () => {
  beforeEach(() => h.fetch.mockReset());
  const answer = (values: object) => h.fetch.mockResolvedValue({ ok: true, status: 200, contentType: 'image/png', body: '', ...values });
  const refused = (key: keyof typeof PERSON_MEDIA_MESSAGES, final = true) => ({ ok: false, final, message: PERSON_MEDIA_MESSAGES[key] });

  it('refuses an internal address for good, and a link that did not answer only for now', async () => {
    for (const [error, expected] of [['blocked', refused('not_public')], ['invalid_url', refused('not_public')],
      ['timeout', refused('unreachable', false)], ['network', refused('unreachable', false)]] as const) {
      h.fetch.mockResolvedValue({ ok: false, error });
      expect(await checkPersonMediaLink(LINK, 'image'), error).toEqual(expected);
    }
  });

  it('reads the status', async () => {
    for (const [status, expected] of [[302, refused('redirect')], [404, refused('not_found')], [410, refused('not_found')],
      [401, refused('refused', false)], [403, refused('refused', false)],
      [429, refused('unreachable', false)], [503, refused('unreachable', false)]] as const) {
      answer({ status });
      expect(await checkPersonMediaLink(LINK, 'image'), String(status)).toEqual(expected);
    }
  });

  it('holds the file to the type and size of the header kind', async () => {
    for (const contentType of ['text/html; charset=utf-8', 'application/octet-stream', 'application/pdf']) {
      answer({ contentType });
      expect(await checkPersonMediaLink(LINK, 'image'), contentType).toEqual(refused('wrong_type'));
    }
    answer({ contentType: 'application/pdf' });
    expect(await checkPersonMediaLink(LINK, 'document')).toEqual({ ok: true });
    answer({ contentLength: MEDIA_HEADER_SPECS.image.maxBytes + 1 });
    expect(await checkPersonMediaLink(LINK, 'image')).toEqual(refused('too_large'));
    for (const values of [{ contentType: '' }, { contentLength: MEDIA_HEADER_SPECS.image.maxBytes }, { contentType: 'IMAGE/JPEG; q=1' }, {}]) {
      answer(values);
      expect(await checkPersonMediaLink(LINK, 'image'), JSON.stringify(values)).toEqual({ ok: true });
    }
  });

  it('says what it is, and never reads the file', async () => {
    answer({});
    await checkPersonMediaLink(LINK, 'image');
    expect(h.fetch.mock.calls).toEqual([[LINK, { method: 'GET', headers: { 'User-Agent': 'BodhinoxConnect-LinkCheck/1.0', Accept: '*/*' } }, { timeoutMs: 5000, discardBody: true }]]);
  });
});

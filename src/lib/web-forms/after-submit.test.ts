// Backlog 189: the address a web form opens after it was sent, and the after_submit value of a PATCH.
import { describe, expect, it } from 'vitest';
import { attachmentDisposition } from '@/lib/media/disposition';
import { AFTER_URL_MAX, afterSubmitUrl } from './after-submit';
import { parseWebFormPatch, WebFormError } from './service';

const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return e instanceof WebFormError ? `${e.status}:${e.code}` : String(e); } };

describe('afterSubmitUrl', () => {
  it('takes a full https address and gives its normal form', () => {
    expect(afterSubmitUrl(' https://Example.com ')).toBe('https://example.com/');
    expect(afterSubmitUrl('HTTPS://example.com/a?b=c#d')).toBe('https://example.com/a?b=c#d');
    expect(afterSubmitUrl('https://example.com/बिल')).toBe('https://example.com/%E0%A4%AC%E0%A4%BF%E0%A4%B2');
  });

  it.each(['', 'example.com', 'http://example.com', 'https:example.com', '//example.com', 'javascript:alert(1)', 'data:text/html,x', 'https://user@example.com',
    'https://user:pass@example.com', 'https://', 'https://example', 'https://exa mple.com', 'https://example.com/a b', 'https://example.com/\u0007', 'ftp://example.com',
    `https://example.com/${'a'.repeat(AFTER_URL_MAX)}`, `https://example.com/${'é'.repeat(AFTER_URL_MAX / 3)}`, null, 5, ['https://example.com'],
  ])('refuses %j', (value) => expect(afterSubmitUrl(value)).toBeNull());
});

describe('parseWebFormPatch after_submit', () => {
  const MEDIA = '55555555-5555-4555-8555-555555555555';
  it('keeps the setting when it is left out (an old client), and sets all three columns otherwise', () => {
    expect(parseWebFormPatch({ name: 'A' })).toEqual({ name: 'A' });
    const none = { after_submit_url: null, after_submit_media_id: null };
    expect(parseWebFormPatch({ after_submit: { type: 'message', url: 'https://example.com', media_id: MEDIA } })).toEqual({ after_submit: 'message', ...none });
    expect(parseWebFormPatch({ after_submit: { type: 'url', url: 'https://example.com', media_id: MEDIA } }))
      .toEqual({ after_submit: 'url', ...none, after_submit_url: 'https://example.com/' });
    expect(parseWebFormPatch({ after_submit: { type: 'file', media_id: MEDIA, url: 'https://example.com' } }))
      .toEqual({ after_submit: 'file', ...none, after_submit_media_id: MEDIA });
  });

  it('names what is wrong', () => {
    for (const value of [null, 'url', [], {}, { type: 'page' }]) expect(code(() => parseWebFormPatch({ after_submit: value }))).toBe('400:invalid');
    for (const url of [undefined, 'http://example.com', 'https://a:b@example.com']) expect(code(() => parseWebFormPatch({ after_submit: { type: 'url', url } }))).toBe('422:after_submit_url');
    for (const media_id of [undefined, null, 'x', `${MEDIA}'`]) expect(code(() => parseWebFormPatch({ after_submit: { type: 'file', media_id } }))).toBe('422:after_submit_file');
  });
});

it('attachmentDisposition keeps the name out of the header syntax, also one cut inside an emoji', () => {
  expect(attachmentDisposition('a"\r\nX: 1.pdf')).toBe(`attachment; filename="a___X: 1.pdf"; filename*=UTF-8''a%22%0D%0AX%3A%201.pdf`);
  expect(attachmentDisposition('ok\ud83d')).toBe(`attachment; filename="ok_"; filename*=UTF-8''ok%EF%BF%BD`);
});

import { describe, expect, it } from 'vitest';
import {
  cleanUploadName, sniffWebchatFile, WEBCHAT_COMPOSER, webchatFileAllowed, webchatFileExt,
} from './capabilities';

const MB = 1024 * 1024;
const bytes = (...values: number[]) => new Uint8Array([...values, ...new Array(16).fill(0)]);

describe('website chat capabilities (v1.2-w3)', () => {
  it('offers only text, emoji, quick replies, notes, photos and PDFs', () => {
    const shown = Object.entries(WEBCHAT_COMPOSER).filter(([, on]) => on).map(([name]) => name).sort();
    expect(shown).toEqual(['document', 'emoji', 'imageCaption', 'notes', 'photo', 'quickReplies', 'text']);
  });

  it('allows photos to 5 MB and PDFs to 16 MB for the team, 5 MB for visitors', () => {
    expect(webchatFileAllowed('image/png', 5 * MB, 'agent')).toEqual({ ok: true, type: 'image' });
    expect(webchatFileAllowed('image/png', 5 * MB + 1, 'agent')).toEqual({ ok: false });
    expect(webchatFileAllowed('application/pdf', 16 * MB, 'agent')).toEqual({ ok: true, type: 'document' });
    expect(webchatFileAllowed('application/pdf', 16 * MB + 1, 'agent')).toEqual({ ok: false });
    expect(webchatFileAllowed('application/pdf', 5 * MB + 1, 'visitor')).toEqual({ ok: false });
    expect(webchatFileAllowed('IMAGE/JPEG; charset=x', 10, 'visitor')).toEqual({ ok: true, type: 'image' });
    for (const mime of ['video/mp4', 'audio/ogg', 'image/svg+xml', 'text/html', '', null, undefined])
      expect(webchatFileAllowed(mime, 10, 'agent')).toEqual({ ok: false });
    for (const size of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(webchatFileAllowed('image/png', size, 'agent')).toEqual({ ok: false });
  });

  it('takes the type from the first bytes only', () => {
    expect(sniffWebchatFile(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(sniffWebchatFile(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffWebchatFile(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61))).toBe('image/gif');
    expect(sniffWebchatFile(bytes(0x47, 0x49, 0x46, 0x38, 0x37, 0x61))).toBe('image/gif');
    expect(sniffWebchatFile(bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50))).toBe('image/webp');
    expect(sniffWebchatFile(bytes(0x25, 0x50, 0x44, 0x46, 0x2d))).toBe('application/pdf');
    // SVG, HTML, a WAV in RIFF, a truncated PNG and an empty body are refused.
    expect(sniffWebchatFile(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffWebchatFile(new TextEncoder().encode('<!doctype html><script>x</script>'))).toBeNull();
    expect(sniffWebchatFile(bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45))).toBeNull();
    expect(sniffWebchatFile(new Uint8Array([0x89, 0x50]))).toBeNull();
    expect(sniffWebchatFile(new Uint8Array())).toBeNull();
  });

  it('cleans a file name: no path, safe characters, its own extension, at most 120 characters', () => {
    expect(cleanUploadName('C:\\Users\\me\\Invoice March.pdf', 'application/pdf')).toBe('Invoice March.pdf');
    expect(cleanUploadName('../../etc/passwd', 'application/pdf')).toBe('passwd.pdf');
    expect(cleanUploadName('photo.exe', 'image/png')).toBe('photo.png');
    expect(cleanUploadName('<script>alert(1)</script>.jpg', 'image/jpeg')).toBe('script.jpg');
    expect(cleanUploadName('a<b>"c".jpg', 'image/jpeg')).toBe('abc.jpg');
    // Any script keeps its letters (combining marks included); controls and direction marks go.
    expect(cleanUploadName('चालान मार्च.pdf', 'application/pdf')).toBe('चालान मार्च.pdf');
    expect(cleanUploadName('청구서 3월.pdf', 'application/pdf')).toBe('청구서 3월.pdf');
    expect(cleanUploadName('Factura año.pdf', 'application/pdf')).toBe('Factura año.pdf');
    expect(cleanUploadName('a\u202Egpj\u0000\r\n.pdf', 'application/pdf')).toBe('agpj.pdf');
    expect(cleanUploadName('', 'image/gif')).toBe('file.gif');
    expect(cleanUploadName(42, 'image/webp')).toBe('file.webp');
    expect(cleanUploadName('...', 'application/pdf')).toBe('file.pdf');
    expect(cleanUploadName(' .. my file . .pdf', 'application/pdf')).toBe('my file.pdf');
    // A long inner run of spaces is not quadratic (it finished in seconds with the old regex).
    const started = Date.now();
    expect(cleanUploadName(`a${' '.repeat(200_000)}b.pdf`, 'application/pdf')).toBe('a.pdf');
    expect(Date.now() - started).toBeLessThan(1000);
    const long = cleanUploadName(`${'a'.repeat(300)}.pdf`, 'application/pdf');
    expect(long.length).toBe(120);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(webchatFileExt('image/jpeg')).toBe('jpg');
  });
});

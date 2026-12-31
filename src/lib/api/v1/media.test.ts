// v3.2-e: what an upload may be, the places a key has for moving files, and a message's file as an answer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_MEDIA, canSendAs, checkUpload, fileResponse, parseUpload, takeTransfer } from './media';

const MB = 1024 * 1024;
const b = (text: string, size = 0) => { const out = new Uint8Array(Math.max(size, text.length)); out.set([...text].map((c) => c.charCodeAt(0))); return out; };
const PNG = '\x89PNG\r\n\x1a\n', JPEG = '\xff\xd8\xff\xe0', PDF = '%PDF-1.7';
const box = (brand: string) => `\0\0\0\x20ftyp${brand}`;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const code = (run: () => unknown) => { try { run(); return 'accepted'; } catch (error) { return `${(error as { status: number }).status} ${(error as { code: string }).code}`; } };

describe('checkUpload', () => {
  it.each([
    [JPEG, 'a.jpg', 'image/jpeg', 'image/jpeg', 'a.jpg'], [JPEG, 'a.jpeg', 'image/jpg', 'image/jpeg', 'a.jpg'], [PNG, 'a.png', '', 'image/png', 'a.png'],
    ['GIF89a', 'a.gif', 'image/gif', 'image/gif', 'a.gif'], ['RIFF\0\0\0\0WEBP', 'a.webp', 'image/webp', 'image/webp', 'a.webp'],
    [PDF, 'a.PDF', 'application/octet-stream', 'application/pdf', 'a.pdf'], ['PK\x03\x04[Content_Types].xml word/document.xml', 'a.docx', DOCX, DOCX, 'a.docx'],
    [box('isom'), 'a.mp4', 'video/mp4', 'video/mp4', 'a.mp4'], [box('M4A '), 'a.m4a', 'audio/x-m4a', 'audio/mp4', 'a.m4a'], [box('mp42'), 'a.m4a', '', 'audio/mp4', 'a.m4a'],
    ['ID3', 'a.mp3', 'audio/mp3', 'audio/mpeg', 'a.mp3'], ['OggS', 'a.ogg', 'audio/ogg; codecs=opus', 'audio/ogg', 'a.ogg'], ['RIFF\0\0\0\0WAVE', 'a.wav', 'audio/x-wav', 'audio/wav', 'a.wav'],
    ['\x1a\x45\xdf\xa3', 'a.webm', 'video/webm', 'video/webm', 'a.webm'], ['\x1a\x45\xdf\xa3', 'a', 'audio/webm', 'audio/webm', 'a.weba'],
  ])('takes %j named %s as %s', (bytes, name, claimed, type, stored) => {
    expect(checkUpload(b(bytes), name, claimed)).toMatchObject({ type, name: stored });
  });

  it('refuses a type that is not the one of the bytes, and every type that is not on the list', () => {
    for (const [bytes, name, claimed] of [['<html><script>', 'a.png', 'image/png'], ['<svg onload=x>', 'a.jpg', ''], [PDF, 'a.png', 'image/png'], [PNG, 'a.pdf', 'application/pdf'],
      [box('heic'), 'a.m4a', 'audio/mp4'], [box('heic'), 'a.mp4', 'video/mp4'], [box('M4A '), 'a.mp4', 'video/mp4'], [PNG, 'a.mp3', 'audio/mpeg'], ['#!AMR', 'a.ogg', 'audio/ogg'],
      ['PK\x03\x04[Content_Types].xml word/document.xml vbaProject.bin', 'a.docx', DOCX], ['PK\x03\x04', 'a.docx', '']])
      expect(code(() => checkUpload(b(bytes), name, claimed)), `${name} ${claimed}`).toBe('415 type_mismatch');
    for (const [bytes, name, claimed] of [['<html>', 'a.html', 'text/html'], ['<svg/>', 'a.svg', 'image/svg+xml'], ['alert(1)', 'a.js', ''], ['hello', 'a.txt', 'text/plain'],
      ['MZ', 'a.exe', 'application/octet-stream'], [PNG, 'a', ''], [PNG, 'constructor.constructor', ''], ['PK\x03\x04', 'a.zip', 'application/zip'], ['fLaC', 'a.flac', 'audio/flac']])
      expect(code(() => checkUpload(b(bytes), name, claimed)), `${name} ${claimed}`).toBe('415 unsupported_type');
  });

  it('keeps pictures to 5 MB and other files to 16 MB', () => {
    expect(code(() => checkUpload(new Uint8Array(0), 'a.png', ''))).toBe('400 bad_request');
    expect(code(() => checkUpload(b(PNG, 5 * MB), 'a.png', ''))).toBe('accepted');
    expect(code(() => checkUpload(b(PNG, 5 * MB + 1), 'a.png', ''))).toBe('413 too_large');
    expect(code(() => checkUpload(b(PDF, 16 * MB), 'a.pdf', ''))).toBe('accepted');
    expect(code(() => checkUpload(b(PDF, 16 * MB + 1), 'a.pdf', ''))).toBe('413 too_large');
  });

  it('stores a safe name that ends as its type does', () => {
    const stored = (name: string) => checkUpload(b(PNG), name, 'image/png').name;
    expect(['../../etc/passwd', 'C:\\x\\a.html', 'a"\r\nSet-Cookie: x.png', '\u202egnp.exe', '.png', '', 'बिल.png'].map(stored))
      .toEqual(['passwd.png', 'a.png', 'a_Set-Cookie_ x.png', 'gnp.png', 'png.png', 'file.png', 'बिल.png']);
    expect(stored(`${'x'.repeat(300)}.png`)).toHaveLength(80);
  });
});

describe('canSendAs', () => {
  it('sends a file only as a type WhatsApp takes it for, and any file as a document', () => {
    const types = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/amr', 'audio/ogg; codecs=opus', 'audio/wav', 'audio/webm', 'application/pdf'];
    const as = (type: string) => types.filter((t) => canSendAs(type, t));
    expect(as('image')).toEqual(['image/jpeg', 'image/png']);
    expect(as('video')).toEqual(['video/mp4']);
    expect(as('audio')).toEqual(['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/amr', 'audio/ogg; codecs=opus']);
    expect(as('document')).toEqual(types);
    for (const type of ['text', 'template', 'interactive']) expect(as(type)).toEqual([]);
  });
});

describe('parseUpload', () => {
  const parse = async (form: FormData | string, type?: string) => {
    const request = new Request('http://x', { method: 'POST', body: form });
    return parseUpload(new Uint8Array(await request.arrayBuffer()), type ?? request.headers.get('content-type')).then((f) => f.type, (e) => `${e.status} ${e.code}`);
  };
  it('takes exactly one file', async () => {
    const form = (...files: (File | string)[]) => { const f = new FormData(); for (const file of files) f.append('file', file); return f; };
    const png = new File([b(PNG)], 'a.png', { type: 'image/png' });
    expect(await parse(form(png))).toBe('image/png');
    for (const bad of [form(), form(png, png), form('https://example.com/a.png')]) expect(await parse(bad)).toBe('400 bad_request');
    expect(await parse('{}', 'application/json')).toBe('400 bad_request');
    expect(await parse('broken', 'multipart/form-data; boundary=x')).toBe('400 bad_request');
  });
});

describe('takeTransfer and fileResponse', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** How many of the key's places are free now. */
  const free = (key: string) => { const taken: (() => void)[] = []; try { for (;;) taken.push(takeTransfer(key)); } catch { /* full */ } taken.forEach((r) => r()); return taken.length; };
  const file = (size: number, name = 'a.pdf') => ({ bytes: new Uint8Array(size).fill(7), type: 'application/pdf', name });
  const get = (signal?: AbortSignal, method = 'GET') => new Request('http://x', { signal, method });

  it('gives a key three places and takes each back once', () => {
    const [first, ...rest] = [takeTransfer('k'), takeTransfer('k'), takeTransfer('k')];
    expect(code(() => takeTransfer('k'))).toBe('429 too_many_transfers');
    expect(free('other')).toBe(API_MEDIA.transfers);
    first(); first();
    expect(free('k')).toBe(1);
    rest.forEach((release) => release());
  });

  it('takes ten at once for all keys together', () => {
    const taken = [0, 1, 2].flatMap((key) => [1, 2, 3].map(() => takeTransfer(`all-${key}`)));
    expect(free('all-3')).toBe(1);
    taken.push(takeTransfer('all-3'));
    expect(code(() => takeTransfer('all-4'))).toBe('429 too_many_transfers');
    taken.pop()!();
    expect(free('all-4')).toBe(1);
    taken.forEach((release) => release());
    expect(free('all-0')).toBe(API_MEDIA.transfers);
  });

  it('holds its place until the last byte is read', async () => {
    const response = fileResponse(get(), file(200_000), takeTransfer('read'));
    expect(free('read')).toBe(2);
    expect((await response.arrayBuffer()).byteLength).toBe(200_000);
    expect(free('read')).toBe(3);
  });

  it('gives its place back when the caller hangs up, stops reading, asks for HEAD or takes too long', async () => {
    const hangUp = new AbortController();
    const response = fileResponse(get(hangUp.signal), file(200_000), takeTransfer('gone'));
    hangUp.abort();
    expect(free('gone')).toBe(3);
    await expect(response.arrayBuffer()).rejects.toThrow();
    fileResponse(get(AbortSignal.abort()), file(9), takeTransfer('gone'));
    fileResponse(get(undefined, 'HEAD'), file(9), takeTransfer('gone'));
    await fileResponse(get(), file(200_000), takeTransfer('gone')).body!.cancel();
    expect(free('gone')).toBe(3);
    vi.useFakeTimers();
    fileResponse(get(), file(200_000), takeTransfer('gone'));
    expect(free('gone')).toBe(2);
    vi.advanceTimersByTime(API_MEDIA.downloadMs);
    expect(free('gone')).toBe(3);
  });

  it('is always a download with a header-safe name', () => {
    const { headers } = fileResponse(get(), file(9, `बिल "x"%0a'.pdf`), () => {});
    expect(headers.get('content-disposition')).toBe(`attachment; filename="___ _x__0a'.pdf"; filename*=UTF-8''%E0%A4%AC%E0%A4%BF%E0%A4%B2%20%22x%22%250a%27.pdf`);
    expect(Object.fromEntries(headers)).toMatchObject({ 'content-type': 'application/pdf', 'content-length': '9', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, no-store' });
  });
});

// A02 (220): which photos are made smaller, and that the original is used whenever the browser cannot do it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isMovingWebp, shrinkPhoto, STICKER_MAX_BYTES, toSticker } from './resize-image';

const MAX = 5 * 1024 * 1024;
const ACCEPT = 'image/png,image/jpeg,image/webp';
const file = (name: string, type: string, bytes = 10) => new File([new Uint8Array(bytes)], name, { type });
let size = { width: 100, height: 100 };
const close = vi.fn(), draw = vi.fn();
const canvas = { width: 0, height: 0, getContext: () => ({ fillRect: vi.fn(), drawImage: draw }) as object | null,
  toBlob: (done: (blob: Blob | null) => void, type: string) => done(new Blob(['small'], { type })) };
const read = vi.fn(async (...args: unknown[]) => { void args; return { ...size, close }; });

beforeEach(() => {
  vi.stubGlobal('createImageBitmap', read);
  vi.stubGlobal('document', { createElement: () => canvas });
});
afterEach(() => vi.unstubAllGlobals());

/** The first bytes of a WebP with these VP8X flags. */
const webp = (flags: number) => new File([new Uint8Array([...Buffer.from('RIFF0000WEBPVP8X'), 10, 0, 0, 0, flags])], 'm.webp', { type: 'image/webp' });

describe('shrinkPhoto', () => {
  it('makes a large photo a JPEG with a longest side of 1600 px, right way up', async () => {
    size = { width: 3000, height: 4000 };
    const out = await shrinkPhoto(file('Beach.day.png', 'image/png'), MAX, ACCEPT);
    expect([out.name, out.type, canvas.width, canvas.height]).toEqual(['Beach.day.jpg', 'image/jpeg', 1200, 1600]);
    expect(read).toHaveBeenCalledWith(expect.anything(), { imageOrientation: 'from-image' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps a small PNG as it is, and makes a photo over 5 MB or of a type the channel refuses a JPEG', async () => {
    size = { width: 1600, height: 900 };
    const small = file('a.png', 'image/png');
    expect(await shrinkPhoto(small, MAX, ACCEPT)).toBe(small);
    expect((await shrinkPhoto(file('b.png', 'image/png', MAX + 1), MAX, ACCEPT)).type).toBe('image/jpeg');
    expect((await shrinkPhoto(file('c.webp', 'image/webp'), MAX, 'image/png,image/jpeg')).type).toBe('image/jpeg');
    expect(canvas.width).toBe(1600);
  });

  it('keeps a very long screenshot readable, and the original when the JPEG would not be smaller', async () => {
    size = { width: 1080, height: 8000 };
    const page = file('page.png', 'image/png');
    expect(await shrinkPhoto(page, MAX, ACCEPT)).toBe(page);
    // Not one that is too heavy to send, nor a WebP, which WhatsApp refuses over 4096 px.
    expect((await shrinkPhoto(file('heavy.png', 'image/png', MAX + 1), MAX, ACCEPT)).type).toBe('image/jpeg');
    expect((await shrinkPhoto(file('page.webp', 'image/webp'), MAX, ACCEPT)).type).toBe('image/jpeg');
    size = { width: 2000, height: 1000 };
    const tiny = file('tiny.png', 'image/png', 3);
    expect(await shrinkPhoto(tiny, MAX, ACCEPT)).toBe(tiny);
  });

  it('knows a moving WebP by its first bytes and leaves it alone', async () => {
    size = { width: 3000, height: 3000 };
    const moving = webp(0b10);
    expect([await isMovingWebp(moving), await isMovingWebp(webp(0b10000)), await isMovingWebp(file('a.webp', 'image/webp'))]).toEqual([true, false, false]);
    expect(await shrinkPhoto(moving, MAX, ACCEPT)).toBe(moving);
  });

  it('gives back the original when the browser cannot read it, and never touches documents or moving pictures', async () => {
    read.mockRejectedValueOnce(new Error('unreadable'));
    const heic = file('d.heic', 'image/heic');
    expect(await shrinkPhoto(heic, MAX, ACCEPT)).toBe(heic);
    read.mockClear();
    for (const kept of [file('e.pdf', 'application/pdf'), file('f.gif', 'image/gif')]) expect(await shrinkPhoto(kept, MAX, ACCEPT)).toBe(kept);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('toSticker (A02, 244)', () => {
  const write = canvas.toBlob;
  afterEach(() => { canvas.toBlob = write; });

  it('draws the whole photo in the middle of 512 x 512 and writes a WebP under 100 KB', async () => {
    size = { width: 2000, height: 1000 };
    const sizes = [STICKER_MAX_BYTES.still + 1, 900], tried: unknown[] = [];
    canvas.toBlob = ((done: (blob: Blob) => void, type: string, quality: number) => { tried.push(quality); done(new Blob([new Uint8Array(sizes.shift()!)], { type })); }) as typeof write;
    draw.mockClear();
    const out = await toSticker(file('Cat.big.jpg', 'image/jpeg')) as File;
    expect([out.name, out.type, out.size, canvas.width, canvas.height]).toEqual(['Cat.big.webp', 'image/webp', 900, 512, 512]);
    expect(draw.mock.calls[0].slice(1)).toEqual([0, 128, 512, 256]);
    expect(tried).toEqual([0.9, 0.75]);
  });

  it('keeps a WebP that is a sticker already, moving or not, and refuses a moving one over 500 KB', async () => {
    size = { width: 512, height: 512 };
    const still = file('s.webp', 'image/webp'), moving = webp(0b10);
    expect([await toSticker(still), await toSticker(moving)]).toEqual([still, moving]);
    const heavy = new File([moving, new Uint8Array(STICKER_MAX_BYTES.moving)], 'h.webp', { type: 'image/webp' });
    expect(await toSticker(heavy)).toBe('too_large');
  });

  it('asks for a WebP where the browser cannot write one, and says when the file is no picture', async () => {
    size = { width: 300, height: 300 };
    canvas.toBlob = (done) => done(new Blob(['png'], { type: 'image/png' }));
    expect(await toSticker(file('a.png', 'image/png'))).toBe('needs_webp');
    const small = file('b.webp', 'image/webp');
    expect(await toSticker(small)).toBe(small);
    read.mockRejectedValueOnce(new Error('unreadable'));
    expect([await toSticker(file('c.png', 'image/png')), await toSticker(file('d.gif', 'image/gif'))]).toEqual(['unreadable', 'unreadable']);
  });
});

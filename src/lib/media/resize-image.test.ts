// A02 (220): which photos are made smaller, and that the original is used whenever the browser cannot do it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shrinkPhoto } from './resize-image';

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

  it('gives back the original when the browser cannot read it, and never touches documents or moving pictures', async () => {
    read.mockRejectedValueOnce(new Error('unreadable'));
    const heic = file('d.heic', 'image/heic');
    expect(await shrinkPhoto(heic, MAX, ACCEPT)).toBe(heic);
    read.mockClear();
    for (const kept of [file('e.pdf', 'application/pdf'), file('f.gif', 'image/gif')]) expect(await shrinkPhoto(kept, MAX, ACCEPT)).toBe(kept);
    expect(read).not.toHaveBeenCalled();
  });
});

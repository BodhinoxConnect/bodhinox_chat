import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { isAdPicture, makeAdImage, safePictureUrl, uploadAdImage } from './ad-image';

const file = (type: string, size = 3) => new File([new Uint8Array(size)], 'ad.png', { type });
const calls = [
  ['upload', () => uploadAdImage('act_1', file('image/png'))],
  ['make', () => makeAdImage('act_1', 'sweets', 'square')],
] as const;

beforeEach(() => h.authFetch.mockReset());

describe('isAdPicture', () => {
  it('takes JPEG or PNG up to 8 MB', () => {
    const max = 8 * 1024 * 1024;
    expect(isAdPicture(file('image/jpeg'))).toBe(true);
    expect(isAdPicture(file('image/png', max))).toBe(true);
    expect(isAdPicture(file('image/png', max + 1))).toBe(false);
    expect(isAdPicture(file('image/gif'))).toBe(false);
  });
});

describe('safePictureUrl', () => {
  it('shows https and blob addresses only', () => {
    expect(safePictureUrl('https://cdn.example.com/a.png?x=1')).toBe('https://cdn.example.com/a.png?x=1');
    expect(safePictureUrl('blob:https://app.example.com/1-2')).toBe('blob:https://app.example.com/1-2');
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:image/svg+xml,<svg/>', 'http://example.com/a.png', '/a.png', '', null, undefined]) {
      expect(safePictureUrl(bad)).toBeUndefined();
    }
  });
});

describe('ad pictures', () => {
  it('shows the stored picture when the AI preview is not a JPEG or PNG', async () => {
    h.authFetch.mockResolvedValue(Response.json({ hash: 'abc', url: 'https://x.test/a.png', preview: 'data:text/html;base64,AQID' }));
    expect((await makeAdImage('act_1', 'sweets', 'tall')).preview).toBe('https://x.test/a.png');
  });

  it('uploads the file to the chosen ad account', async () => {
    h.authFetch.mockResolvedValue(Response.json({ hash: 'abc' }));
    const image = await uploadAdImage('act_1', file('image/png'));
    expect(image).toMatchObject({ hash: 'abc', url: null });
    expect(image.preview).toMatch(/^blob:/);
    const [url, init] = h.authFetch.mock.calls[0];
    const form = init.body as FormData;
    expect(url).toBe('/api/meta-ads/images');
    expect(form.get('adAccountId')).toBe('act_1');
    expect((form.get('file') as File).name).toBe('ad.png');
  });

  it('sends the prompt, shape and ad account to the AI', async () => {
    h.authFetch.mockResolvedValue(Response.json({ hash: 'abc', url: 'u', preview: 'data:image/png;base64,AQID' }));
    const image = await makeAdImage('act_1', 'sweets', 'tall');
    expect(image).toMatchObject({ hash: 'abc', url: 'u' });
    expect(image.preview).toMatch(/^blob:/);
    const shown = await (await fetch(image.preview)).blob();
    expect(shown.type).toBe('image/png');
    expect([...new Uint8Array(await shown.arrayBuffer())]).toEqual([1, 2, 3]);
    const [url, init] = h.authFetch.mock.calls[0];
    expect(url).toBe('/api/meta-ads/ai');
    expect(JSON.parse(init.body as string)).toEqual({ action: 'image', adAccountId: 'act_1', shape: 'tall', prompt: 'sweets' });
  });

  it.each(calls)("%s throws the server's error code, or generic", async (_, call) => {
    h.authFetch.mockResolvedValueOnce(Response.json({ error: 'image_not_supported' }, { status: 422 }));
    await expect(call()).rejects.toThrow('image_not_supported');
    h.authFetch.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(call()).rejects.toThrow('generic');
    h.authFetch.mockResolvedValueOnce(Response.json({}));
    await expect(call()).rejects.toThrow('generic');
  });
});

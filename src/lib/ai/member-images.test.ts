// What each provider is asked for, and how a refusal is told from a failure. No real provider is called.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateMemberImage, memberImageSizes, type MemberImageInput } from './member-images';
import type { AiConfig } from './types';

const config = (provider: string, keyMode = 'own') => ({ provider, model: 'm', apiKey: 'key', baseUrl: null, keyMode }) as unknown as AiConfig;
const input = (over: Partial<MemberImageInput> = {}): MemberImageInput => ({ prompt: 'A red kite', size: 'square', productNote: '', logoMediaId: null, ...over });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]).toString('base64');
const logo = { type: 'image/png', base64: 'TE9HTw==' };

async function ask(provider: string, over: Partial<MemberImageInput>, answer: unknown, withLogo = false, status = 200) {
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(answer), { status }));
  const made = await generateMemberImage(config(provider), input(over), withLogo ? logo : null, fetcher as unknown as typeof fetch);
  const [url, init] = fetcher.mock.calls[0];
  return { made, url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
}
const gemini = (data: string) => ({ candidates: [{ content: { parts: [{ inlineData: { data } }] } }] });
const openai = (data: string) => ({ data: [{ b64_json: data }] });

afterEach(() => vi.unstubAllEnvs());

describe('generateMemberImage', () => {
  it.each([
    ['square', '1:1', '1024x1024', /^A square picture/], ['portrait', '2:3', '1024x1536', /^An upright 2:3 portrait picture/],
    ['wide', '3:2', '1536x1024', /^A wide 3:2 landscape picture/],
  ] as const)('asks both providers for a %s picture', async (size, aspectRatio, pixels, words) => {
    const g = await ask('gemini', { size }, gemini(PNG));
    expect(g.body.generationConfig.imageConfig).toEqual({ aspectRatio });
    expect(g.body.contents[0].parts).toEqual([{ text: expect.stringMatching(words) }]);
    expect(g.url).not.toContain('key');
    expect(g.headers.get('x-goog-api-key')).toBe('key');
    expect(g.made.type).toBe('image/png');
    const o = await ask('openai', { size }, openai(JPEG));
    expect(o.url).toBe('https://api.openai.com/v1/images/generations');
    expect(o.body).toMatchObject({ size: pixels, n: 1, output_format: 'jpeg', prompt: expect.stringMatching(words) });
    expect(o.body).not.toHaveProperty('images');
    expect(o.made.type).toBe('image/jpeg');
  });

  it('sends the product and the logo along', async () => {
    const g = await ask('gemini', { productNote: 'Cotton kite' }, gemini(PNG), true);
    expect(g.body.contents[0].parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: logo.base64 } });
    expect(g.body.contents[0].parts[1].text).toMatch(/logo of the business[\s\S]*The product: Cotton kite\nThe picture: A red kite$/);
    const o = await ask('openai', {}, openai(JPEG), true);
    expect(o.url).toBe('https://api.openai.com/v1/images/edits');
    expect(o.body.images).toEqual([{ image_url: `data:image/png;base64,${logo.base64}` }]);
  });

  it('names a refused description, and anything that is not a picture', async () => {
    const refused = { code: 'image_refused', status: 422 }, failed = { code: 'image_failed', status: 502 };
    await expect(ask('openai', {}, {}, false, 400)).rejects.toMatchObject(refused);
    await expect(ask('gemini', {}, { promptFeedback: { blockReason: 'SAFETY' } })).rejects.toMatchObject(refused);
    await expect(ask('gemini', {}, { candidates: [{ finishReason: 'IMAGE_SAFETY' }] })).rejects.toMatchObject(refused);
    await expect(ask('gemini', {}, { candidates: [{ finishReason: 'STOP' }] })).rejects.toMatchObject(failed);
    await expect(ask('openai', {}, null)).rejects.toMatchObject(failed);
    await expect(ask('openai', {}, openai(Buffer.from('<html>').toString('base64')))).rejects.toMatchObject(failed);
    await expect(ask('openai', {}, {}, false, 500)).rejects.toMatchObject(failed);
  });

  it('calls nobody while all AI is off', async () => {
    vi.stubEnv('AI_ENABLED', 'false');
    const fetcher = vi.fn();
    await expect(generateMemberImage(config('openai'), input(), null, fetcher)).rejects.toMatchObject({ code: 'ai_disabled' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('offers sizes only where the provider makes pictures', () => {
  expect(memberImageSizes(config('openai'))).toEqual(['square', 'portrait', 'wide']);
  expect(memberImageSizes(config('gemini'))).toEqual(['square', 'portrait', 'wide']);
  for (const none of [null, config('anthropic'), config('openai', 'managed')]) expect(memberImageSizes(none)).toEqual([]);
});

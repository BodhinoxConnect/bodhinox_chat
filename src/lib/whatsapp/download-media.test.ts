import { afterEach, expect, it, vi } from 'vitest';
import { downloadMedia } from './meta-api';

afterEach(() => vi.unstubAllGlobals());
const args = { downloadUrl: 'https://lookaside.example/a', accessToken: 't' };
/** Meta's file server with these answers; returns the Range of each request. */
function meta(...answers: Response[]) {
  const asked: (string | null)[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    asked.push(new Headers(init.headers).get('range'));
    return answers.shift()!;
  });
  return asked;
}
const part = (range: string) => new Response('mg', { status: 206, headers: { 'content-type': 'audio/ogg', 'content-range': range } });
const whole = () => new Response('img', { headers: { 'content-type': 'audio/ogg' } });

it('asks Meta for one part of a file, and without a range for the whole file as before', async () => {
  expect(meta(part('bytes 1-2/3'))).toEqual([]);
  expect(await downloadMedia({ ...args, range: 'bytes=1-2' })).toEqual({ buffer: Buffer.from('mg'), contentType: 'audio/ogg', contentRange: 'bytes 1-2/3' });
  const asked = meta(whole());
  expect(await downloadMedia(args)).toEqual({ buffer: Buffer.from('img'), contentType: 'audio/ogg' });
  expect(asked).toEqual([null]);
});

it('takes the whole file when Meta ignores, refuses or does not describe the part', async () => {
  const file = { buffer: Buffer.from('img'), contentType: 'audio/ogg' };
  meta(whole());
  expect(await downloadMedia({ ...args, range: 'bytes=1-2' })).toEqual(file);
  for (const answer of [new Response('no', { status: 416 }), part('bytes 1-2/*')]) {
    const asked = meta(answer, whole());
    expect(await downloadMedia({ ...args, range: 'bytes=1-2' })).toEqual(file);
    expect(asked).toEqual(['bytes=1-2', null]);
  }
});

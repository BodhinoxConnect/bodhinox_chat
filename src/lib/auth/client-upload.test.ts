// v3.3-d: authUpload, the raw file upload with progress: the CSRF proof, one retry after a rejected session, and stopping.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authUpload } from './client';

const sent: { method: string; url: string; headers: Record<string, string>; body?: unknown }[] = [];
let answers: { status: number; text: string }[] = [];
let hold = false;

class FakeXhr {
  status = 0;
  responseText = '';
  upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  onloadend = () => {};
  private call = { method: '', url: '', headers: {} as Record<string, string>, body: undefined as unknown };
  open(method: string, url: string) { Object.assign(this.call, { method, url }); }
  setRequestHeader(name: string, value: string) { this.call.headers[name] = value; }
  abort() { this.onloadend(); }
  send(body: unknown) {
    sent.push({ ...this.call, body });
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
    if (hold) return;
    const next = answers.shift()!;
    this.status = next.status;
    this.responseText = next.text;
    this.onloadend();
  }
}

const file = new Blob(['picture']);
const refreshes = vi.fn();
beforeEach(() => {
  sent.length = 0;
  hold = false;
  refreshes.mockReset();
  vi.stubGlobal('window', { location: { protocol: 'http:', origin: 'http://app.test' } });
  vi.stubGlobal('document', { cookie: 'bnx_csrf=proof' });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  // The session check of a refresh: signed in again.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => { refreshes(url); return new Response(JSON.stringify({ session: { accountId: 'w1' } })); }));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('sends the raw file with its type and the CSRF proof, and tells the progress', async () => {
  answers = [{ status: 201, text: '{"media":{"id":"m1"}}' }];
  const onProgress = vi.fn();
  expect(await authUpload('/api/instagram/posts/media', file, { contentType: 'image/png', onProgress })).toEqual({ status: 201, json: { media: { id: 'm1' } } });
  expect(sent).toEqual([{ method: 'POST', url: '/api/instagram/posts/media', headers: { 'content-type': 'image/png', 'x-csrf-token': 'proof' }, body: file }]);
  expect(onProgress).toHaveBeenCalledWith(0.25);
});

it('tries once more after a rejected session, and never after another refusal', async () => {
  answers = [{ status: 401, text: '{}' }, { status: 201, text: '{}' }];
  expect((await authUpload('/api/x', file, { contentType: 'image/png' })).status).toBe(201);
  expect(refreshes).toHaveBeenCalledWith('/api/auth/session');
  answers = [{ status: 413, text: '<html>' }];
  expect(await authUpload('/api/x', file, { contentType: 'image/png' })).toEqual({ status: 413, json: {} });
  expect(sent).toHaveLength(3);
});

it('stops', async () => {
  hold = true;
  const stop = new AbortController();
  const upload = authUpload('/api/x', file, { contentType: 'image/png', signal: stop.signal });
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  stop.abort();
  expect(await upload).toEqual({ status: 0, json: {} });
  expect((await authUpload('/api/x', file, { contentType: 'image/png', signal: stop.signal })).status).toBe(0);
  expect(sent).toHaveLength(1);
});

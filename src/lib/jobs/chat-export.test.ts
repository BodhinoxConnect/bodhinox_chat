// The media half of the chat export job and its email, with storage mocked. The job itself: chat-export.integration.test.ts.
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reads: [] as string[], object: null as null | ((key: string) => ReadableStream<Uint8Array>) }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  getPrivateObject: async (key: string) => { h.reads.push(key); return { body: h.object!(key), size: undefined }; },
}));

import { ExportTooLargeError, StreamingZip } from './workspace-export';
import { chatExportEmail, ownMediaKey, planMedia, writeMedia, type MediaObject } from './chat-export';
import { mediaObjectUrl } from '@/lib/storage/client';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', E = '33333333-3333-4333-8333-333333333333';
const MB = 1024 * 1024;
const key = (name: string, account = A) => `account-${account}/${name}`;
const url = (name: string) => mediaObjectUrl('chat-media', key(name));
const objects = (entries: [string, number, (string | null)?][]) => new Map<string, MediaObject>(entries.map(([name, bytes, original]) =>
  [key(name), { key: key(name), contentType: 'image/jpeg', bytes, name: original ?? name }]));
const stream = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } });
function memorySink() {
  const chunks: Uint8Array[] = [];
  return { chunks, write: async (chunk: Uint8Array) => { chunks.push(chunk); }, finish: async () => 0, abort: async () => {} };
}
beforeEach(() => { h.reads = []; h.object = () => stream(new Uint8Array([1, 2, 3])); });

describe('which files go into the zip', () => {
  it('reads only this workspace\'s own private chat media', () => {
    expect(ownMediaKey(A, url('a.jpg'))).toBe(key('a.jpg'));
    for (const other of ['https://cdn.example.com/a.jpg', 'https://scontent.cdninstagram.com/x', mediaObjectUrl('flow-media', key('a.jpg')),
      mediaObjectUrl('chat-media', key('a.jpg', B)), mediaObjectUrl('chat-media', `${key('..')}/x`), mediaObjectUrl('chat-media', 'a.jpg'),
      `https://evil.test${url('a.jpg')}`, '/api/media/object', '', null])
      expect(ownMediaKey(A, other), String(other)).toBeNull();
    const plan = planMedia(A, ['https://cdn.example.com/a.jpg', url('a.jpg')], objects([['a.jpg', 5]]), false);
    expect(plan).toEqual({ files: [{ key: key('a.jpg'), path: 'media/0001-a.jpg' }], skipped: 1 });
  });

  it('keeps the newest files within 250 MB and numbers them oldest first', () => {
    const plan = planMedia(A, [url('old.jpg'), url('mid.jpg'), url('new.jpg')], objects([['old.jpg', 1], ['mid.jpg', 100 * MB], ['new.jpg', 150 * MB]]), false);
    expect(plan.files.map((f) => f.path)).toEqual(['media/0001-mid.jpg', 'media/0002-new.jpg']);
    expect(plan.skipped).toBe(1);
  });

  it('keeps at most 500 files, counts one used twice once, and skips one that is not stored', () => {
    const names = Array.from({ length: 502 }, (_, i) => `f${i}.jpg`);
    const plan = planMedia(A, [...names.map(url), url('f501.jpg')], objects(names.map((name) => [name, 1])), false);
    expect(plan.files).toHaveLength(500);
    expect(plan.files[0].key).toBe(key('f2.jpg'));
    expect(plan.skipped).toBe(2);
    expect(planMedia(A, [url('gone.jpg')], new Map(), false)).toEqual({ files: [], skipped: 1 });
  });

  it('masks a number in a file name for a masked member', () => {
    const named = objects([['a.jpg', 1, '919876543210.jpg']]);
    expect(planMedia(A, [url('a.jpg')], named, false).files[0].path).toContain('919876543210');
    expect(planMedia(A, [url('a.jpg')], named, true).files[0].path).not.toContain('9876543210');
  });
});

describe('writing the files', () => {
  it('leaves out a file that is gone, and reads by this workspace\'s storage key', async () => {
    h.object = (k) => { if (k.endsWith('gone.jpg')) throw Object.assign(new Error('x'), { name: 'NoSuchKey' }); return stream(new Uint8Array([1, 2]), new Uint8Array([3])); };
    const sink = memorySink();
    const zip = new StreamingZip(sink);
    const written = await writeMedia(zip, A, [{ key: key('gone.jpg'), path: 'media/0001-gone.jpg' }, { key: key('a.jpg'), path: 'media/0002-a.jpg' }]);
    await zip.close();
    expect([...written]).toEqual([[key('a.jpg'), 'media/0002-a.jpg']]);
    expect(h.reads).toEqual([`${A}/chat-media/${key('gone.jpg')}`, `${A}/chat-media/${key('a.jpg')}`]);
    const archive = await JSZip.loadAsync(Buffer.concat(sink.chunks));
    expect(Object.keys(archive.files)).toEqual(['media/0002-a.jpg']);
    expect([...await archive.file('media/0002-a.jpg')!.async('uint8array')]).toEqual([1, 2, 3]);
  });

  it('passes on any other storage failure', async () => {
    h.object = () => { throw new Error('storage down'); };
    await expect(writeMedia(new StreamingZip(memorySink()), A, [{ key: key('a.jpg'), path: 'media/0001-a.jpg' }])).rejects.toThrow('storage down');
  });

  it('stops when more bytes arrive than were declared', async () => {
    const chunk = new Uint8Array(64 * MB);
    let sent = 0;
    h.object = () => new ReadableStream<Uint8Array>({ pull(c) { sent += 1; c.enqueue(chunk); } });
    await expect(writeMedia(new StreamingZip({ ...memorySink(), write: async () => {} }), A, [{ key: key('a.jpg'), path: 'media/0001-a.jpg' }]))
      .rejects.toBeInstanceOf(ExportTooLargeError);
    expect(sent).toBeLessThan(8);
  });
});

it('emails a sign-in link and nothing about the customer', () => {
  const mail = chatExportEmail(E, 'https://app.example.test', 'en');
  expect(mail.subject).toBe('Your chat export is ready');
  expect(mail.text).toContain(`https://app.example.test/api/chat-exports/${E}/download`);
  expect(mail.text).toContain('24 hours');
  expect(chatExportEmail(E, 'https://app.example.test', 'hi').subject).toMatch(/[\u0900-\u097f]/);
});

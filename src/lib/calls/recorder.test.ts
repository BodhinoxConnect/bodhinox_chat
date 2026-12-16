// v2.0-e the browser side of call recording with every browser API faked: mixing, ordered upload with retries, and one
// recording per live call.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CallRecordings, ChunkUploader, createCallRecorder, openAudioContext, pickRecordingMime, recordingStore, type RecorderApis, type RecordingSources } from './recorder';
import { UPLOAD_BACKLOG_MAX } from './recording-limits';

const blob = (text: string) => new Blob([text]);
const json = (body: unknown, status = 200) => Response.json(body, { status });
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

class FakeRecorder {
  static all: FakeRecorder[] = [];
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  timeslice = 0;
  constructor(public stream: unknown, public options: MediaRecorderOptions) { FakeRecorder.all.push(this); }
  start(timeslice: number) { this.timeslice = timeslice; this.state = 'recording'; }
  pause() { this.state = 'paused'; }
  resume() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.emit('last'); this.onstop?.(); }
  emit(text: string) { this.ondataavailable?.({ data: blob(text) }); }
}
const connected: unknown[] = [];
const close = vi.fn(async () => undefined);
const context = (state = 'running', resume: (self: { state: string }) => Promise<void> = async () => undefined) => {
  const self = {
    state, resume: () => resume(self), close,
    createMediaStreamDestination: () => ({ stream: 'mixed' }),
    createMediaStreamSource: (stream: unknown) => ({ connect: () => connected.push(stream) }),
  };
  return self as unknown as AudioContext;
};
const apis = (types = ['audio/webm;codecs=opus', 'audio/mp4']): RecorderApis => ({
  isTypeSupported: (type) => types.includes(type),
  createContext: () => context(),
  createRecorder: (stream, options) => new FakeRecorder(stream, options) as unknown as MediaRecorder,
  createStream: (track) => `stream of ${String(track)}` as unknown as MediaStream,
});
const sources = { local: 'mic' as unknown as MediaStreamTrack, remote: 'caller' as unknown as MediaStream };

beforeEach(() => { FakeRecorder.all = []; connected.length = 0; close.mockClear(); });

describe('createCallRecorder', () => {
  it('records webm, or mp4 where webm is not supported, or not at all', () => {
    expect(pickRecordingMime(() => true)?.base).toBe('audio/webm');
    expect(pickRecordingMime((type) => type === 'audio/mp4')).toEqual({ type: 'audio/mp4', base: 'audio/mp4' });
    expect(pickRecordingMime(() => false)).toBeNull();
  });
  it('mixes both sides, hands over 5-second pieces, pauses, and closes the audio context after the last piece', async () => {
    const chunks: Blob[] = [];
    const recorder = createCallRecorder(apis(), context(), sources, 'audio/webm;codecs=opus', (chunk) => chunks.push(chunk));
    const fake = FakeRecorder.all[0];
    expect(connected).toEqual(['stream of mic', 'caller']);
    expect([fake.stream, fake.timeslice, fake.options]).toEqual(['mixed', 5000, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 }]);
    fake.emit('one');
    fake.emit('');
    recorder.pause();
    expect(fake.state).toBe('paused');
    recorder.resume();
    await recorder.stop();
    await recorder.stop();
    expect(await Promise.all(chunks.map((c) => c.text()))).toEqual(['one', 'last']);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('closes the audio context when the browser refuses to record', () => {
    const refusing = { ...apis(), createRecorder: () => { throw new Error('NotSupported'); } };
    expect(() => createCallRecorder(refusing, context(), sources, 'audio/mp4', () => undefined)).toThrow('NotSupported');
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('starts a suspended audio context, and refuses one the browser keeps suspended', async () => {
    const never = () => new Promise<void>(() => undefined);
    const wakes = context('suspended', async (self) => { self.state = 'running'; });
    expect(await openAudioContext({ createContext: () => wakes }, never)).toBe(wakes);
    expect(close).not.toHaveBeenCalled();
    const waits: number[] = [];
    await expect(openAudioContext({ createContext: () => context('suspended', never) }, async (ms) => { waits.push(ms); })).rejects.toThrow('not running');
    expect([waits, close.mock.calls.length]).toEqual([[3000], 1]);
  });
});

describe('ChunkUploader', () => {
  function uploader(answer: (index: number, attempt: number) => Response | Promise<Response>) {
    const sent: string[] = [], waits: number[] = [];
    const fail = vi.fn();
    let active = 0, most = 0;
    const up = new ChunkUploader('call', async (url, init) => {
      most = Math.max(most, ++active);
      const index = Number(url.split('/').pop());
      sent.push(`${index}:${await (init!.body as Blob).text()}`);
      try { return await answer(index, sent.length); } finally { active--; }
    }, async (ms) => { waits.push(ms); }, fail);
    return { up, sent, waits, fail, most: () => most };
  }

  it('sends the pieces in order, one at a time', async () => {
    const u = uploader((index) => json({ stored: true, next: index + 1 }));
    for (const text of ['a', 'b', 'c']) u.up.push(blob(text));
    await u.up.finish();
    expect(u.sent).toEqual(['0:a', '1:b', '2:c']);
    expect(u.most()).toBe(1);
    u.up.push(blob('d'));
    await u.up.finish();
    expect(u.sent.at(-1)).toBe('3:d');
    expect(u.fail).not.toHaveBeenCalled();
  });
  it('tries the same piece again after a network error, 429 and 5xx, waiting longer each time', async () => {
    const u = uploader((index, attempt) => {
      if (attempt === 1) throw new TypeError('offline');
      return attempt === 2 ? json({}, 429) : attempt === 3 ? json({}, 503) : json({ next: index + 1 });
    });
    u.up.push(blob('a'));
    await u.up.finish();
    expect(u.sent).toEqual(['0:a', '0:a', '0:a', '0:a']);
    expect(u.waits).toEqual([1000, 2000, 4000]);
  });
  it('jumps to the piece the server wants after a 409, and fails when it wants one that is gone', async () => {
    const u = uploader((index, attempt) => (attempt === 1 ? json({ next: 2 }, 409) : json({ next: index + 1 })));
    for (const text of ['a', 'b', 'c']) u.up.push(blob(text));
    await u.up.finish();
    expect(u.sent).toEqual(['0:a', '2:c']);
    const gone = uploader((_index, attempt) => (attempt === 1 ? json({ next: 1 }) : json({ next: 0 }, 409)));
    gone.up.push(blob('a'));
    gone.up.push(blob('b'));
    await gone.up.finish();
    expect(gone.fail).toHaveBeenCalledTimes(1);
  });
  it('fails at once when the server refuses the piece, and never loops on an answer that makes no progress', async () => {
    for (const status of [413, 404, 400]) {
      const u = uploader(() => json({ code: 'no' }, status));
      u.up.push(blob('a'));
      await u.up.finish();
      expect([u.sent.length, u.fail.mock.calls.length, u.up.failed]).toEqual([1, 1, true]);
    }
    const stuck = uploader((index) => json({ next: index }, 409));
    stuck.up.push(blob('a'));
    await stuck.up.finish();
    expect(stuck.up.failed).toBe(true);
  });
  it('fails when too many pieces wait, and gives up in the end once the call is over', async () => {
    const hang = uploader(() => new Promise<Response>(() => undefined));
    for (let i = 0; i <= UPLOAD_BACKLOG_MAX; i++) hang.up.push(blob('x'));
    expect(hang.fail).toHaveBeenCalledTimes(1);
    const down = uploader(() => json({}, 503));
    down.up.push(blob('a'));
    await down.up.finish();
    expect(down.up.failed).toBe(true);
    expect(down.sent.length).toBeLessThan(12);
  });
});

describe('CallRecordings', () => {
  const live = { id: 'c1', status: 'live' as const, held: false };
  function setup(start: (body: { manual?: boolean }, attempt: number) => Response, options: { chunk?: () => Response; types?: string[]; context?: () => AudioContext; sources?: () => RecordingSources } = {}) {
    const calls: { path: string; body: unknown; keepalive?: boolean }[] = [];
    let starts = 0;
    const recordings = new CallRecordings({
      ...apis(options.types), ...(options.context ? { createContext: options.context } : {}), sleep: async () => undefined, sources: options.sources ?? (() => sources),
      fetch: async (url, init) => {
        const path = url.replace('/api/calls/c1/recording', '') || '/';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : await (init?.body as Blob).text();
        calls.push({ path, body, ...(init?.keepalive ? { keepalive: true } : {}) });
        if (path === '/') return start(body, ++starts);
        if (path === '/complete') return json({ status: 'processing' });
        return options.chunk?.() ?? json({ next: Number(path.split('/').pop()) + 1 });
      },
    });
    return { recordings, calls, paths: () => calls.map((c) => c.path) };
  }
  const yes = () => json({ recording: true, recording_id: 'r', chunk_ms: 5000, bitrate: 32000 }, 201);
  const state = () => recordingStore.get('c1');

  it('records one live call once: starts, pauses on hold, then sends the rest and closes when the call leaves', async () => {
    const t = setup(yes);
    t.recordings.sync([{ ...live, status: 'connecting' }]);
    expect(t.calls).toEqual([]);
    t.recordings.sync([live]);
    t.recordings.sync([{ ...live }]);
    await flush();
    expect(state()).toBe('recording');
    expect(t.calls).toEqual([{ path: '/', body: { mime_type: 'audio/webm' } }]);
    FakeRecorder.all[0].emit('one');
    t.recordings.sync([{ ...live, held: true }]);
    expect([state(), FakeRecorder.all[0].state]).toEqual(['paused', 'paused']);
    t.recordings.sync([live]);
    expect([state(), FakeRecorder.all[0].state]).toEqual(['recording', 'recording']);
    t.recordings.sync([]);
    await flush();
    expect(t.calls.slice(1)).toEqual([
      { path: '/chunks/0', body: 'one' }, { path: '/chunks/1', body: 'last' }, { path: '/complete', body: { partial: false }, keepalive: true },
    ]);
    expect([state(), FakeRecorder.all.length]).toEqual(['idle', 1]);
  });
  it('shows nothing when recording is off, another tab records, or the route is gone; asks when the agent chooses', async () => {
    for (const answer of [() => json({ recording: false, reason: 'off' }), () => json({ recording: false, reason: 'exists' }), () => json({}, 404)]) {
      const t = setup(answer);
      t.recordings.sync([live]);
      await flush();
      t.recordings.sync([]);
      expect([state(), FakeRecorder.all.length, t.paths().includes('/complete')]).toEqual(['idle', 0, false]);
    }
    const t = setup((body) => (body.manual ? yes() : json({ recording: false, reason: 'ask' })));
    t.recordings.sync([live]);
    await flush();
    expect([state(), FakeRecorder.all.length]).toEqual(['ask', 0]);
    recordingStore.requestManual('c1');
    await flush();
    expect(state()).toBe('recording');
    expect(t.calls[1].body).toEqual({ mime_type: 'audio/webm', manual: true });
    t.recordings.stop();
    await flush();
    expect(t.paths().at(-1)).toBe('/complete');
  });
  it('asks again when the call is not accepted on the server yet', async () => {
    const t = setup((_, attempt) => (attempt < 3 ? json({}, 404) : yes()));
    t.recordings.sync([live]);
    await flush();
    expect([state(), t.calls.length]).toEqual(['recording', 3]);
    t.recordings.stop();
    await flush();
  });
  it('a call we place waits for the customer\'s side, so both are recorded; without it nothing is started', async () => {
    let asked = 0;
    const late = setup(yes, { sources: () => (++asked < 3 ? { ...sources, remote: null } : sources) });
    connected.length = 0;
    late.recordings.sync([live]);
    await flush();
    expect([state(), late.paths(), connected]).toEqual(['recording', ['/'], ['stream of mic', 'caller']]);
    late.recordings.sync([]);
    await flush();
    const never = setup(yes, { sources: () => ({ ...sources, remote: null }) });
    never.recordings.sync([live]);
    await flush();
    expect([state(), never.calls]).toEqual(['failed', []]);
    never.recordings.sync([]);
    // Ended while waiting: nothing is asked of the server.
    const ended = setup(yes, { sources: () => ({ ...sources, remote: null }) });
    ended.recordings.sync([live]);
    ended.recordings.sync([]);
    await flush();
    expect([state(), ended.calls]).toEqual(['idle', []]);
  });
  it('shows "not recording" when storage is off or a piece is refused, and closes that recording as partial', async () => {
    const off = setup(() => json({ code: 'storage_unavailable' }, 503));
    off.recordings.sync([live]);
    await flush();
    expect(state()).toBe('failed');
    off.recordings.sync([]);
    const full = setup(yes, { chunk: () => json({ code: 'too_large' }, 413) });
    full.recordings.sync([live]);
    await flush();
    FakeRecorder.all[0].emit('one');
    await flush();
    expect(state()).toBe('failed');
    expect(FakeRecorder.all[0].state).toBe('inactive');
    expect(full.calls.at(-1)).toMatchObject({ path: '/complete', body: { partial: true } });
    // Holding or ending the call afterwards neither restarts nor completes it twice.
    full.recordings.sync([{ ...live, held: true }]);
    full.recordings.sync([]);
    await flush();
    expect(full.paths().filter((p) => p === '/complete')).toHaveLength(1);
  });
  it('shows "not recording" and closes the empty recording when the browser holds the sound back', async () => {
    const t = setup(yes, { context: () => context('suspended', () => new Promise(() => undefined)) });
    t.recordings.sync([live]);
    await flush();
    expect([state(), FakeRecorder.all.length, t.paths()]).toEqual(['failed', 0, ['/', '/complete']]);
    t.recordings.sync([]);
    await flush();
    expect(t.paths()).toEqual(['/', '/complete']);
  });
  it('records nothing, and closes the sound, when the call ends while the browser is starting it', async () => {
    let wake = () => undefined as void;
    const slow = new CallRecordings({
      ...apis(), sleep: () => new Promise(() => undefined), sources: () => sources,
      createContext: () => context('suspended', (self) => new Promise((resolve) => { wake = () => { self.state = 'running'; resolve(); }; })),
      fetch: async (url) => (url.endsWith('/complete') ? json({ status: 'empty' }) : yes()),
    });
    slow.sync([live]);
    await flush();
    expect(state()).toBe('idle');
    slow.sync([]);
    wake();
    await flush();
    expect([FakeRecorder.all.length, close.mock.calls.length, state()]).toEqual([0, 1, 'idle']);
  });
  it('does nothing in a browser that cannot record, and closes a recording whose call ended while it was starting', async () => {
    const none = setup(yes, { types: [] });
    none.recordings.sync([live]);
    await flush();
    expect(none.calls).toEqual([]);
    none.recordings.sync([]);
    const t = setup(yes);
    t.recordings.sync([live]);
    t.recordings.sync([]);
    await flush();
    expect([FakeRecorder.all.length, t.paths(), state()]).toEqual([0, ['/', '/complete'], 'idle']);
  });
});

describe('a teammate on the call (v2.0-h)', () => {
  it('adds their voice to a running recording, and not to a stopped one', async () => {
    const recorder = createCallRecorder(apis(), context(), sources, 'audio/webm', () => undefined);
    recorder.addSource('guest' as unknown as MediaStream);
    expect(connected).toEqual(['stream of mic', 'caller', 'guest']);
    await recorder.stop();
    recorder.addSource('late' as unknown as MediaStream);
    expect(connected).toHaveLength(3);
  });
});

/**
 * Browser side of call recording (v2.0-e). Plain classes with every browser API injected, so the flow is tested
 * without a DOM; src/components/calls/use-call-recording.ts wires the real ones in.
 *
 * - createCallRecorder mixes our microphone clone and the caller into one stream and records it in 5-second pieces.
 *   Mute needs nothing here (the clone is already silent); hold pauses, so a customer on hold is not recorded.
 * - ChunkUploader sends the pieces one at a time, in order. A piece is tried again after a network error; when too many
 *   wait, or the server refuses one, the recording stops and is kept as partial.
 * - CallRecordings follows the call controller's sessions: it asks the server to start when a call goes live, and
 *   sends what is left and closes the recording when the call leaves this tab. A closed or crashed tab cannot do that:
 *   the hourly sweep then keeps what had arrived, marked partial.
 */
import type { SessionView } from './call-controller';
import { AUDIO_START_MS, RECORDING_BITRATE, RECORDING_CHUNK_MS, UPLOAD_BACKLOG_MAX } from './recording-limits';

export type RecordingMime = 'audio/webm' | 'audio/mp4';

/** What MediaRecorder is asked for, and the base type the server stores; null when this browser can record neither. */
export function pickRecordingMime(isTypeSupported: (type: string) => boolean): { type: string; base: RecordingMime } | null {
  if (isTypeSupported('audio/webm;codecs=opus')) return { type: 'audio/webm;codecs=opus', base: 'audio/webm' };
  if (isTypeSupported('audio/mp4')) return { type: 'audio/mp4', base: 'audio/mp4' };
  return null;
}

export interface RecorderApis {
  isTypeSupported: (type: string) => boolean;
  createContext: () => AudioContext;
  createRecorder: (stream: MediaStream, options: MediaRecorderOptions) => MediaRecorder;
  createStream: (track: MediaStreamTrack) => MediaStream;
}

export interface RecordingSources { local: MediaStreamTrack | null; remote: MediaStream | null }

export interface CallRecorder {
  pause(): void;
  resume(): void;
  /** v2.0-h: one more voice in the recording (a teammate who joined the call). */
  addSource(stream: MediaStream): void;
  /** Resolves once the last piece has been handed over. */
  stop(): Promise<void>;
}

/**
 * An audio context that is running. A browser may hold sound back until the member clicks in the tab; a suspended
 * context records silence, so this throws instead when it has not started after AUDIO_START_MS.
 */
export async function openAudioContext(apis: Pick<RecorderApis, 'createContext'>, sleep: (ms: number) => Promise<void>): Promise<AudioContext> {
  const context = apis.createContext();
  if (context.state !== 'running') await Promise.race([context.resume().catch(() => undefined), sleep(AUDIO_START_MS)]);
  // Read again after the wait (TypeScript keeps the narrowed type).
  if ((context.state as AudioContextState) === 'running') return context;
  void context.close().catch(() => undefined);
  throw new Error('audio context not running');
}

/** Mixes both sides and records at once; closes the context when it stops. Throws when the browser refuses. */
export function createCallRecorder(apis: Pick<RecorderApis, 'createRecorder' | 'createStream'>, context: AudioContext,
  sources: RecordingSources, mime: string, onChunk: (chunk: Blob) => void): CallRecorder {
  let recorder: MediaRecorder;
  let mixed: MediaStreamAudioDestinationNode;
  try {
    mixed = context.createMediaStreamDestination();
    if (sources.local) context.createMediaStreamSource(apis.createStream(sources.local)).connect(mixed);
    if (sources.remote) context.createMediaStreamSource(sources.remote).connect(mixed);
    recorder = apis.createRecorder(mixed.stream, { mimeType: mime, audioBitsPerSecond: RECORDING_BITRATE });
    recorder.ondataavailable = (event) => { if (event.data.size) onChunk(event.data); };
    recorder.start(RECORDING_CHUNK_MS);
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
  let stopping: Promise<void> | null = null;
  return {
    pause: () => { if (recorder.state === 'recording') recorder.pause(); },
    resume: () => { if (recorder.state === 'paused') recorder.resume(); },
    addSource: (stream) => { if (recorder.state !== 'inactive') context.createMediaStreamSource(stream).connect(mixed); },
    stop: () => stopping ??= new Promise<void>((resolve) => {
      // The browser fires the last dataavailable, then stop.
      recorder.onstop = () => resolve();
      if (recorder.state === 'inactive') resolve();
      else recorder.stop();
    }).then(() => { void context.close().catch(() => undefined); }),
  };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Sleep = (ms: number) => Promise<void>;

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];
/** After the call has ended a piece is tried this many more times (about 45 s), inside the server's 2 minutes of grace. */
const FINAL_ATTEMPTS = 8;

export class ChunkUploader {
  private queue: Blob[] = [];
  /** The index of queue[0]. */
  private index = 0;
  private running: Promise<void> | null = null;
  private finishing = false;
  failed = false;

  constructor(private readonly callId: string, private readonly fetch: Fetch, private readonly sleep: Sleep,
    /** Called once when the upload cannot go on. */
    private readonly onFail: () => void) {}

  push(chunk: Blob): void {
    if (this.failed || !chunk.size) return;
    this.queue.push(chunk);
    if (this.queue.length > UPLOAD_BACKLOG_MAX) this.fail();
    else this.run();
  }

  /** Resolves when every piece is stored, or the upload has failed. */
  async finish(): Promise<void> {
    this.finishing = true;
    this.run();
    while (this.running) await this.running;
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.queue = [];
    this.onFail();
  }

  private run(): void {
    if (this.running || this.failed || !this.queue.length) return;
    this.running = this.pump().finally(() => {
      this.running = null;
      // A piece that arrived just as the last one finished.
      this.run();
    });
  }

  private async pump(): Promise<void> {
    let failures = 0;
    while (this.queue.length && !this.failed) {
      const next = await this.send(this.queue[0], this.index);
      if (this.failed) return;
      if (next === 'retry') {
        failures++;
        if (this.finishing && failures > FINAL_ATTEMPTS) return this.fail();
        await this.sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]);
        continue;
      }
      // The server is behind what we no longer have, or refused the piece for good.
      if (next === null || next < this.index) return this.fail();
      failures = next === this.index ? failures + 1 : 0;
      if (failures > FINAL_ATTEMPTS) return this.fail();
      this.queue.splice(0, next - this.index);
      this.index = next;
    }
  }

  /** The index the server wants next, 'retry' for a passing failure, null when it will never take this piece. */
  private async send(chunk: Blob, index: number): Promise<number | 'retry' | null> {
    let response: Response;
    try {
      response = await this.fetch(`/api/calls/${this.callId}/recording/chunks/${index}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: chunk,
      });
    } catch {
      return 'retry';
    }
    if (response.status === 429 || response.status >= 500) return 'retry';
    if (!response.ok && response.status !== 409) return null;
    const body = await response.json().catch(() => null) as { next?: unknown } | null;
    return typeof body?.next === 'number' ? body.next : null;
  }
}

// ---- what the call bar shows ---------------------------------------------------------------------------------

export type RecordingState = 'idle' | 'ask' | 'recording' | 'paused' | 'failed';

const states = new Map<string, RecordingState>();
const listeners = new Set<() => void>();
let onManual: ((callId: string) => void) | null = null;
let onSource: ((callId: string, stream: MediaStream) => void) | null = null;

/** The state of each call's recording in this tab, for the call bar. */
export const recordingStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  get: (callId: string): RecordingState => states.get(callId) ?? 'idle',
  set(callId: string, state: RecordingState): void {
    if (recordingStore.get(callId) === state) return;
    if (state === 'idle') states.delete(callId);
    else states.set(callId, state);
    for (const listener of listeners) listener();
  },
  /** The agent pressed Record ("agent chooses"). */
  requestManual: (callId: string): void => onManual?.(callId),
  onManual(handler: ((callId: string) => void) | null): void { onManual = handler; },
  /** v2.0-h: a teammate joined the call; their voice goes into its recording, now or when it starts. */
  addSource: (callId: string, stream: MediaStream): void => onSource?.(callId, stream),
  onSource(handler: ((callId: string, stream: MediaStream) => void) | null): void { onSource = handler; },
};

// ---- one recording per live call -----------------------------------------------------------------------------

export interface CallRecordingsDeps extends RecorderApis {
  fetch: Fetch;
  sleep: Sleep;
  sources: (callId: string) => RecordingSources | undefined;
}

interface Entry {
  held: boolean;
  /** The call has left this tab. */
  gone: boolean;
  starting: boolean;
  recorder: CallRecorder | null;
  uploader: ChunkUploader | null;
  closed: boolean;
  /** v2.0-h: the teammate on the call. */
  guest?: MediaStream;
}

/** An unclear answer can connect before the server has it as accepted: ask again for a short while. */
const START_ATTEMPTS = 5;
const START_RETRY_MS = 3_000;
const COMPLETE_ATTEMPTS = 3;

export class CallRecordings {
  private entries = new Map<string, Entry>();

  constructor(private readonly deps: CallRecordingsDeps) {
    recordingStore.onManual((callId) => { void this.start(callId, true); });
    recordingStore.onSource((callId, stream) => {
      const entry = this.entries.get(callId);
      if (!entry) return;
      entry.guest = stream;
      entry.recorder?.addSource(stream);
    });
  }

  /** Follows the controller's sessions: called with every new snapshot. */
  sync(sessions: readonly Pick<SessionView, 'id' | 'status' | 'held'>[]): void {
    for (const session of sessions) {
      const entry = this.entries.get(session.id);
      if (!entry) {
        if (session.status !== 'live') continue;
        this.entries.set(session.id, { held: session.held, gone: false, starting: false, recorder: null, uploader: null, closed: false });
        void this.start(session.id, false);
      } else if (entry.held !== session.held) {
        entry.held = session.held;
        this.applyHold(session.id, entry);
      }
    }
    const here = new Set(sessions.map((session) => session.id));
    for (const [id, entry] of this.entries) if (!here.has(id)) this.leave(id, entry);
  }

  /** The dashboard is going away: close what is being recorded. */
  stop(): void {
    recordingStore.onManual(null);
    recordingStore.onSource(null);
    for (const [id, entry] of this.entries) this.leave(id, entry);
  }

  private leave(id: string, entry: Entry): void {
    entry.gone = true;
    this.entries.delete(id);
    recordingStore.set(id, 'idle');
    void this.close(id, entry);
  }

  private applyHold(id: string, entry: Entry): void {
    if (!entry.recorder || entry.closed) return;
    if (entry.held) entry.recorder.pause();
    else entry.recorder.resume();
    recordingStore.set(id, entry.held ? 'paused' : 'recording');
  }

  private async start(id: string, manual: boolean): Promise<void> {
    const entry = this.entries.get(id);
    const mime = pickRecordingMime(this.deps.isTypeSupported);
    if (!entry || !mime || entry.starting || entry.recorder || entry.closed) return;
    entry.starting = true;
    const show = (state: RecordingState) => { if (!entry.gone) recordingStore.set(id, state); };
    if (manual) show('idle');
    try {
      if (!await this.customerHeard(id, entry)) {
        show('failed');
        return;
      }
      const response = await this.requestStart(id, entry, mime.base, manual);
      if (!response) return;
      const body = response.ok ? await response.json().catch(() => null) as { recording?: boolean; reason?: string } | null : null;
      if (!body?.recording) {
        // 404: recording is off on the server, or the call is over. Off and "another tab records" show nothing either.
        if (body?.reason === 'ask') show('ask');
        else if (!response.ok && response.status !== 404) show('failed');
        return;
      }
      const uploader = new ChunkUploader(id, this.deps.fetch, this.deps.sleep, () => {
        show('failed');
        void this.close(id, entry);
      });
      entry.uploader = uploader;
      const context = entry.gone ? null : await openAudioContext(this.deps, this.deps.sleep);
      // The call may have ended while the browser started the sound.
      const sources = entry.gone ? undefined : this.deps.sources(id);
      if (context && sources) entry.recorder = createCallRecorder(this.deps, context, sources, mime.type, (chunk) => uploader.push(chunk));
      else void context?.close().catch(() => undefined);
      if (!entry.recorder) {
        show('failed');
        await this.close(id, entry);
        return;
      }
      if (entry.guest) entry.recorder.addSource(entry.guest);
      show('recording');
      if (entry.held) this.applyHold(id, entry);
    } catch {
      show('failed');
      if (entry.uploader) await this.close(id, entry);
    } finally {
      entry.starting = false;
    }
  }

  /**
   * A call we place (v2.0-c) can be accepted before Meta's answer is applied in this tab; until then the customer's side
   * is missing and only ours would be recorded. False when it never comes; nothing was started on the server then.
   */
  private async customerHeard(id: string, entry: Entry): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      const sources = this.deps.sources(id);
      if (!sources || sources.remote) return true;
      if (attempt >= START_ATTEMPTS) return false;
      await this.deps.sleep(START_RETRY_MS);
      if (entry.gone) return false;
    }
  }

  private async requestStart(id: string, entry: Entry, mime: RecordingMime, manual: boolean): Promise<Response | null> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.deps.fetch(`/api/calls/${id}/recording`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mime_type: mime, ...(manual ? { manual: true } : {}) }),
      });
      if (response.status !== 404 || attempt >= START_ATTEMPTS) return response;
      await this.deps.sleep(START_RETRY_MS);
      if (entry.gone) return null;
    }
  }

  /** Stop, send what is left, tell the server. Once per recording, and only if the server started one. */
  private async close(id: string, entry: Entry): Promise<void> {
    if (entry.closed || !entry.uploader) return;
    entry.closed = true;
    await entry.recorder?.stop();
    await entry.uploader.finish();
    const body = JSON.stringify({ partial: entry.uploader.failed });
    for (let attempt = 0; attempt < COMPLETE_ATTEMPTS; attempt++) {
      const response = await this.deps.fetch(`/api/calls/${id}/recording/complete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
      }).catch(() => null);
      // Still unclear after this: the hourly sweep closes it.
      if (response && response.status !== 429 && response.status < 500) return;
      await this.deps.sleep(BACKOFF_MS[attempt]);
    }
  }
}

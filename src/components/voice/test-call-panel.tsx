'use client';

// ca1-e browser test call (design 3.8): a member talks to an AI agent from the "Phone calls" tab, through the microphone.
//
// The microphone is asked for FIRST; when it is refused nothing is created. The server then makes the call and the room
// and answers with a token for that one room. livekit-client is loaded with a dynamic import, only when a test starts.
// The token is kept in no state and no storage: it lives in the library's room object and goes with it.
//
// The browser ends the test itself, through the end route, when the member says so, when the AI leaves, when the AI has
// not joined 20 s after the reply, and 10 s after the longest call time (the 10 s let the AI say goodbye). It never
// connects again by itself.
//
// TestCallController holds the whole behaviour over injected browser parts, so it is tested without a DOM.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { Mic, PhoneOff, Volume2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';

/** From the server's reply until the AI must be in the room. */
export const AGENT_JOIN_MS = 20_000;
/** After the longest call time, counted from joining: room for the AI's goodbye. */
export const GOODBYE_MS = 10_000;

export type TestCallPhase = 'idle' | 'asking_mic' | 'connecting' | 'talking' | 'ended' | 'failed';

/** Why a test did not start or stopped. Each has one sentence under Voice.testCall.reasons. */
export const TEST_CALL_REASONS = [
  // the microphone; nothing was created
  'mic_denied', 'mic_missing', 'mic_busy', 'mic_failed',
  // the start request
  'not_configured', 'ai_off', 'line_off', 'no_agent', 'plan_off', 'workspace_suspended', 'test_running', 'test_limit',
  'rate_limited', 'forbidden', 'unavailable', 'dispatch_failed', 'start_failed',
  // the room
  'connect_failed', 'agent_absent', 'workspace_busy', 'platform_busy',
  // an end
  'by_you', 'agent_left', 'time_limit', 'call_ended',
] as const;
export type TestCallReason = (typeof TEST_CALL_REASONS)[number];

export interface TestCallState {
  phase: TestCallPhase;
  reason: TestCallReason | null;
  /** The test that ran (for the link to its page), or with test_running the member's other open test. */
  callId: string | null;
  /** Whole seconds of talk time left; only while talking. */
  secondsLeft: number | null;
  /** The browser blocks sound until a click: show "Turn sound on". */
  soundBlocked: boolean;
  micStopped: boolean;
}

const IDLE: TestCallState = { phase: 'idle', reason: null, callId: null, secondsLeft: null, soundBlocked: false, micStopped: false };

export interface TestRoomHandlers {
  onAgentJoined(): void;
  onAgentLeft(): void;
  /**
   * The room is gone and the library has given up, or the server closed it. Not called for our own disconnect. Also called
   * while connect() is still failing, before it rejects.
   */
  onDisconnected(): void;
  onSoundBlocked(blocked: boolean): void;
  /** False: it works again. */
  onMicStopped(stopped: boolean): void;
}

export interface TestRoom {
  enableMic(): Promise<void>;
  /** Must run inside a click when sound is blocked. */
  startAudio(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface TestCallBrowser {
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Asks for the microphone. Rejects with the DOM error of getUserMedia. */
  getMic(): Promise<{ getTracks(): { stop(): void }[] }>;
  connect(url: string, token: string, handlers: TestRoomHandlers): Promise<TestRoom>;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** What the server answers for a refused start, as a reason. An unknown code is start_failed: no code is ever shown. */
const START_CODES: readonly TestCallReason[] = [
  'not_configured', 'ai_off', 'line_off', 'no_agent', 'plan_off', 'workspace_suspended', 'test_running', 'test_limit', 'dispatch_failed',
];
/** Why ca1-b's gate closed a test whose claim it refused; read from the call after the room ended. */
const GATE_REASONS: readonly TestCallReason[] = ['line_off', 'no_agent', 'plan_off', 'workspace_suspended', 'workspace_busy', 'platform_busy'];

function startReason(status: number, code: unknown): TestCallReason {
  const known = START_CODES.find((reason) => reason === code);
  if (known) return known;
  return status === 429 ? 'rate_limited' : status === 403 ? 'forbidden' : status === 404 ? 'unavailable' : 'start_failed';
}

/** The DOM error names of getUserMedia. */
export function micReason(error: unknown): TestCallReason {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'mic_denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'mic_missing';
  if (name === 'NotReadableError' || name === 'AbortError') return 'mic_busy';
  return 'mic_failed';
}

const active = (phase: TestCallPhase) => phase === 'asking_mic' || phase === 'connecting' || phase === 'talking';

export class TestCallController {
  private state: TestCallState = IDLE;
  private readonly listeners = new Set<() => void>();
  /** Raised by every start and every stop: a step of an older run then does nothing. */
  private run = 0;
  private room: TestRoom | null = null;
  private callId: string | null = null;
  private agentJoined = false;
  private connected = false;
  private joinedAt = 0;
  private maxSeconds = 0;
  private timeouts: unknown[] = [];
  private ticker: unknown = null;

  constructor(private readonly browser: TestCallBrowser, private readonly agentId: string) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getState = (): TestCallState => this.state;

  private set(change: Partial<TestCallState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private clearTimers(): void {
    for (const handle of this.timeouts) this.browser.clearTimeout(handle);
    this.timeouts = [];
    if (this.ticker !== null) this.browser.clearInterval(this.ticker);
    this.ticker = null;
  }

  private postEnd(callId: string): Promise<void> {
    // keepalive: the request must survive a page that is closing.
    return this.browser.fetch(`/api/voice/test-calls/${callId}/end`, { method: 'POST', keepalive: true }).then(() => undefined, () => undefined);
  }

  /** Starts a test. Does nothing while one is starting or running. */
  async start(): Promise<void> {
    if (active(this.state.phase)) return;
    const run = ++this.run;
    this.agentJoined = false;
    this.connected = false;
    this.callId = null;
    this.set({ ...IDLE, phase: 'asking_mic' });

    try {
      // Only the permission is wanted here; the library opens the microphone itself once the room is joined.
      for (const track of (await this.browser.getMic()).getTracks()) track.stop();
    } catch (error) {
      if (run === this.run) this.set({ phase: 'failed', reason: micReason(error) });
      return;
    }
    if (run !== this.run) return;
    this.set({ phase: 'connecting' });

    let started: { call_id: string; url: string; token: string; max_call_seconds: number };
    try {
      const response = await this.browser.fetch('/api/voice/test-calls', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_id: this.agentId }),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (response.status !== 201 || !body) {
        if (run !== this.run) return;
        const reason = startReason(response.status, body?.code);
        this.set({ phase: 'failed', reason, callId: reason === 'test_running' && typeof body?.call_id === 'string' ? body.call_id : null });
        return;
      }
      started = body as typeof started;
    } catch {
      if (run === this.run) this.set({ phase: 'failed', reason: 'start_failed' });
      return;
    }
    // Cancelled while the server was answering: the call exists, so it is ended.
    if (run !== this.run) return void this.postEnd(started.call_id);

    this.callId = started.call_id;
    this.maxSeconds = started.max_call_seconds;
    this.set({ callId: started.call_id });
    this.timeouts.push(this.browser.setTimeout(() => { if (!this.agentJoined) void this.stop(run, 'failed', 'agent_absent', true); }, AGENT_JOIN_MS));

    let room: TestRoom;
    try {
      room = await this.browser.connect(started.url, started.token, this.handlers(run));
    } catch {
      return void this.stop(run, 'failed', 'connect_failed', true);
    }
    // Stopped while connecting: stop() has ended the call already; this room only has to go.
    if (run !== this.run) return void room.disconnect().catch(() => undefined);
    this.room = room;
    try {
      await room.enableMic();
    } catch (error) {
      return void this.stop(run, 'failed', micReason(error), false);
    }
    if (run !== this.run) return;

    this.connected = true;
    this.joinedAt = this.browser.now();
    this.timeouts.push(this.browser.setTimeout(() => void this.stop(run, 'ended', 'time_limit', false), this.maxSeconds * 1000 + GOODBYE_MS));
    this.talkWhenReady(run);
  }

  private talkWhenReady(run: number): void {
    if (run !== this.run || !this.connected || !this.agentJoined || this.state.phase !== 'connecting') return;
    const left = () => Math.max(0, this.maxSeconds - Math.floor((this.browser.now() - this.joinedAt) / 1000));
    this.set({ phase: 'talking', secondsLeft: left() });
    this.ticker = this.browser.setInterval(() => {
      const secondsLeft = left();
      if (run === this.run && secondsLeft !== this.state.secondsLeft) this.set({ secondsLeft });
    }, 1000);
  }

  private handlers(run: number): TestRoomHandlers {
    const mine = () => run === this.run;
    // Until connect() has answered, its result decides: a blocked network must read "could not connect", not "the AI left".
    const open = () => mine() && this.room !== null;
    return {
      onAgentJoined: () => {
        if (!mine()) return;
        this.agentJoined = true;
        this.talkWhenReady(run);
      },
      onAgentLeft: () => {
        if (open()) void this.stop(run, this.agentJoined ? 'ended' : 'failed', this.agentJoined ? 'agent_left' : 'agent_absent', true);
        else if (mine()) this.agentJoined = false;
      },
      onDisconnected: () => {
        if (open()) void this.stop(run, this.agentJoined ? 'ended' : 'failed', this.agentJoined ? 'call_ended' : 'agent_absent', true);
      },
      onSoundBlocked: (blocked) => { if (mine()) this.set({ soundBlocked: blocked }); },
      onMicStopped: (stopped) => { if (mine()) this.set({ micStopped: stopped }); },
    };
  }

  /**
   * The one way out of a run: leaves the room, drops it with its token, and tells the server. With `askWhy` the call is
   * read once afterwards, because the server may have closed it with a reason the member should see.
   */
  private async stop(run: number, phase: 'ended' | 'failed', reason: TestCallReason, askWhy: boolean): Promise<void> {
    if (run !== this.run) return;
    const settled = ++this.run;
    this.clearTimers();
    const { room, callId } = this;
    this.room = null;
    this.set({ phase, reason, callId, secondsLeft: null, soundBlocked: false, micStopped: false });
    if (room) await room.disconnect().catch(() => undefined);
    if (!callId) return;
    await this.postEnd(callId);
    if (!askWhy) return;
    const why = await this.browser.fetch(`/api/voice/calls/${callId}`, { cache: 'no-store' })
      .then(async (response) => (response.ok ? await response.json() as { status?: unknown; reason?: unknown } : null), () => null);
    const gate = why?.status === 'failed' ? GATE_REASONS.find((known) => known === why.reason) : undefined;
    // Not when the member has started again in the meantime.
    if (gate && settled === this.run) this.set({ phase: 'failed', reason: gate });
  }

  /** "End call", or "Cancel" while connecting. */
  end(): Promise<void> {
    return active(this.state.phase) ? this.stop(this.run, 'ended', 'by_you', false) : Promise.resolve();
  }

  /** Ends the member's other open test (409 test_running), so a new one can start. */
  async endOther(): Promise<void> {
    const { phase, reason, callId } = this.state;
    if (phase !== 'failed' || reason !== 'test_running' || !callId) return;
    await this.postEnd(callId);
    if (this.state.callId === callId && this.state.phase === 'failed') this.set({ ...IDLE });
  }

  /** Inside a click. */
  async turnSoundOn(): Promise<void> {
    const { room } = this;
    if (!room) return;
    await room.startAudio().then(() => { if (room === this.room) this.set({ soundBlocked: false }); }, () => undefined);
  }

  /** The panel is going away: a running test is ended, never left behind. */
  dispose(): void {
    void this.end();
    this.listeners.clear();
  }
}

// ------------------------------------------------------------------------------------------------------------ the browser

/** The real browser parts. livekit-client is imported here and nowhere else, so it is loaded only when a test starts. */
export function browserTestCall(): TestCallBrowser {
  return {
    fetch: (url, init) => authFetch(url, init),
    getMic: () => {
      if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(Object.assign(new Error('no microphone'), { name: 'NotFoundError' }));
      return navigator.mediaDevices.getUserMedia({ audio: true });
    },
    connect: async (url, token, handlers) => {
      const { Room, RoomEvent, Track } = await import('livekit-client');
      const room = new Room();
      const sounds = new Set<HTMLMediaElement>();
      // One person and one agent per room, so every other participant is the AI.
      room
        .on(RoomEvent.ParticipantConnected, () => handlers.onAgentJoined())
        .on(RoomEvent.ParticipantDisconnected, () => { if (room.remoteParticipants.size === 0) handlers.onAgentLeft(); })
        .on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === Track.Kind.Audio) sounds.add(track.attach()); })
        .on(RoomEvent.TrackUnsubscribed, (track) => { for (const element of track.detach()) sounds.delete(element); })
        .on(RoomEvent.AudioPlaybackStatusChanged, () => handlers.onSoundBlocked(!room.canPlaybackAudio))
        // The microphone is the only local track, and this panel has no mute button: a local mute is the library's way of
        // saying that the microphone was lost and could not be opened again. After a full reconnect it is published anew.
        .on(RoomEvent.TrackMuted, (_track, who) => { if (who === room.localParticipant) handlers.onMicStopped(true); })
        .on(RoomEvent.TrackUnmuted, (_track, who) => { if (who === room.localParticipant) handlers.onMicStopped(false); })
        .on(RoomEvent.LocalTrackUnpublished, () => handlers.onMicStopped(true))
        .on(RoomEvent.LocalTrackPublished, (track) => handlers.onMicStopped(track.isMuted))
        .on(RoomEvent.MediaDevicesError, () => handlers.onMicStopped(true))
        .on(RoomEvent.Disconnected, () => handlers.onDisconnected());
      await room.connect(url, token);
      if (room.remoteParticipants.size > 0) handlers.onAgentJoined();
      if (!room.canPlaybackAudio) handlers.onSoundBlocked(true);
      return {
        enableMic: async () => { await room.localParticipant.setMicrophoneEnabled(true); },
        startAudio: () => room.startAudio(),
        disconnect: async () => {
          room.removeAllListeners();
          await room.disconnect();
          sounds.clear();
        },
      };
    },
    now: () => Date.now(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (handle) => window.clearInterval(handle as number),
  };
}

// --------------------------------------------------------------------------------------------------------------- the view

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

export interface TestCallPanelViewProps {
  state: TestCallState;
  onStart(): void;
  onEnd(): void;
  onEndOther(): void;
  onSoundOn(): void;
  startRef?: React.Ref<HTMLButtonElement>;
  endRef?: React.Ref<HTMLButtonElement>;
}

export function TestCallPanelView({ state, onStart, onEnd, onEndOther, onSoundOn, startRef, endRef }: TestCallPanelViewProps) {
  const t = useTranslations('Voice.testCall');
  const { phase, reason } = state;
  const running = active(phase);
  const status = phase === 'asking_mic' ? t('state.askingMic') : phase === 'connecting' ? t('state.connecting')
    : phase === 'talking' ? t('state.talking') : reason ? t(`reasons.${reason}`) : '';

  return (
    <section id="agent-calls-test" aria-labelledby="agent-calls-test-title" className="border-border flex flex-col gap-3 rounded-lg border p-4" data-test-call={phase}>
      <h3 id="agent-calls-test-title" className="text-sm font-medium">{t('title')}</h3>
      <p id="agent-calls-test-note" className="text-muted-foreground text-xs">{t('note')}</p>

      {/* Read aloud on every change. The time left stays outside, or it would talk over the call. */}
      <p role="status" id="agent-calls-test-status" className={phase === 'failed' ? 'text-destructive text-sm' : 'text-sm'}>
        {phase === 'talking' ? <span aria-hidden className="bg-primary me-2 inline-block size-2 rounded-full motion-safe:animate-pulse" /> : null}
        {status}
        {running && state.micStopped ? <span className="text-destructive block">{t('micStopped')}</span> : null}
      </p>
      {phase === 'talking' && state.secondsLeft !== null ? (
        <p id="agent-calls-test-time" className="text-muted-foreground text-xs tabular-nums">{t('timeLeft', { time: clock(state.secondsLeft) })}</p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {running ? (
          <Button ref={endRef} type="button" variant="destructive" onClick={onEnd} id="agent-calls-test-end">
            <PhoneOff aria-hidden />{phase === 'talking' ? t('end') : t('cancel')}
          </Button>
        ) : (
          <Button ref={startRef} type="button" variant="outline" onClick={onStart} id="agent-calls-test-start" aria-describedby="agent-calls-test-note">
            <Mic aria-hidden />{phase === 'idle' ? t('start') : t('startAgain')}
          </Button>
        )}
        {running && state.soundBlocked ? (
          <Button type="button" variant="outline" onClick={onSoundOn} id="agent-calls-test-sound"><Volume2 aria-hidden />{t('turnSoundOn')}</Button>
        ) : null}
        {phase === 'failed' && reason === 'test_running' && state.callId ? (
          <Button type="button" variant="outline" onClick={onEndOther} id="agent-calls-test-end-other">{t('endRunning')}</Button>
        ) : null}
        {!running && state.callId && reason !== 'test_running' ? (
          <Link href={`/inbox/calls/ai/${state.callId}`} className="text-primary text-sm underline underline-offset-4" id="agent-calls-test-view">{t('viewCall')}</Link>
        ) : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------- the container

/**
 * The test call of one saved agent, inside the "Phone calls" tab. Shows nothing until the server says tests are set up
 * (GET /api/voice/test-calls), and nothing when it could not be asked.
 */
export function TestCallPanel({ agentId, createBrowser = browserTestCall }: { agentId: string; createBrowser?: () => TestCallBrowser }) {
  const [available, setAvailable] = useState(false);
  const controller = useMemo(() => new TestCallController(createBrowser(), agentId), [agentId, createBrowser]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const startRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLButtonElement>(null);
  const wasRunning = useRef(false);

  useEffect(() => {
    let current = true;
    authFetch('/api/voice/test-calls', { cache: 'no-store' })
      .then(async (response) => (response.ok ? (await response.json() as { available?: unknown }).available === true : false), () => false)
      .then((value) => { if (current) setAvailable(value); });
    return () => { current = false; };
  }, []);

  useEffect(() => () => controller.dispose(), [controller]);

  // Focus follows the one button that matters: "End call" once connected, "Start" again afterwards.
  const running = active(state.phase);
  useEffect(() => {
    if (state.phase === 'talking') endRef.current?.focus();
    else if (!running && wasRunning.current) startRef.current?.focus();
    wasRunning.current = running;
  }, [state.phase, running]);

  if (!available) return null;
  return (
    <TestCallPanelView state={state} startRef={startRef} endRef={endRef} onStart={() => void controller.start()} onEnd={() => void controller.end()}
      onEndOther={() => void controller.endOther()} onSoundOn={() => void controller.turnSoundOn()} />
  );
}

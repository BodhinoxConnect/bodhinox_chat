/**
 * Browser-side call state for the dashboard shell (v2.0-b). Plain class, no React, every dependency injected
 * (requests, microphone, WebRTC sessions, BroadcastChannel, storage, timers), so the provider stays thin and the
 * flow is unit-tested without a DOM.
 *
 * - Polls GET /api/calls/active every poll_ms; when calling is off for the member it re-checks every 5 minutes;
 *   on 429 it doubles the interval. In the browser its timers run in a worker (worker-timers.ts) so a background tab
 *   still rings in time; wake() polls at once when the tab is shown again.
 * - Answer: microphone FIRST (denied or missing = inline message, no claim, the call keeps ringing for others),
 *   then claim, then the WebRTC answer, then POST answer. A failed session start gives the claim back.
 *   An unclear answer (202) stays "connecting" and is never re-posted. A refused one lets the call ring here again.
 * - End while the answer is on its way: our side closes at once, the hang-up is posted after the answer has settled
 *   (Meta refuses to end a call whose accept it has not seen yet).
 * - Up to two sessions: answering a second call holds the live one; nothing resumes automatically.
 * - Tabs of the same member share a heartbeat on BroadcastChannel('bodhinox-calls') so they neither ring for nor show
 *   the lost-call bar for a call that is live in another tab.
 * - A call of mine that the server still has open, with no session here and none in another tab, is shown as the
 *   lost-call bar (after a crash, a reload or an unclear hang-up); End there is a manual hang-up.
 * - Calls ended in this tab are remembered in sessionStorage so a late poll cannot resurrect them.
 * - Place a call (v2.0-c): microphone first, then one POST with our offer under an id made here; an unclear result is
 *   never re-posted. Meta's SDP answer is polled from the call's session route and applied once.
 * - Send a ringing call to a teammate, or take one over as an admin (v2.0-h). The active poll also carries the invites and
 *   bridges of a live call a teammate joins; bridge-controller.ts acts on them.
 */
import { DIAL_TIMEOUT_SECONDS } from '@/lib/whatsapp/calling/state';
import { ACTIVE_POLL_MS, CALL_SESSION_POLL_MS, DISABLED_RECHECK_MS, MAX_SESSIONS } from './limits';
import { assessQuality, type Quality, type QualitySample } from './quality';

export interface CallInfo {
  id: string;
  started_at: string;
  conversation_id: string | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
  number: { id: string; label: string };
  /** v2.0-c: set on a call placed by this member. */
  direction?: 'outbound';
}
export interface MineInfo extends CallInfo {
  status: 'connecting' | 'live';
  accepted_at: string | null;
}

/** v2.0-h, owner and admin: a call that rings for someone else. */
export interface WatchedInfo extends CallInfo { ringing_for: string | null }
/** v2.0-h: a teammate asks this member to join a live call. */
export interface BridgeInviteInfo { bridge_id: string; expires_at: string; from: { name: string | null }; call: CallInfo; recording?: boolean }
/** v2.0-h: a live call with a teammate on it, seen by either of the two. */
export interface BridgeInfo {
  bridge_id: string; call_id: string; role: 'host' | 'guest'; status: string; handed_over: boolean;
  peer: { id: string; name: string | null }; call?: CallInfo; recording?: boolean;
}

export interface SessionLike {
  start(offerSdp: string, iceServers: RTCIceServer[], micTrack: MediaStreamTrack): Promise<string>;
  startOutbound(iceServers: RTCIceServer[], micTrack: MediaStreamTrack): Promise<string>;
  applyAnswer(answerSdp: string): Promise<void>;
  setMuted(muted: boolean): void;
  setHeld(held: boolean): void;
  onState(listener: (state: RTCPeerConnectionState) => void): () => void;
  sampleQuality(): Promise<QualitySample | null>;
  /** v2.0-e: both sides of the call, for the recorder. */
  recordingSources?(): { local: MediaStreamTrack | null; remote: MediaStream | null };
  /** v2.0-h: send this track to the customer instead of the microphone; null goes back. */
  setOutgoingTrack?(track: MediaStreamTrack | null): Promise<void>;
  close(): void;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type NoticeKey = 'teammateAnswering' | 'callEnded' | 'answerFailed' | 'answerUncertain' | 'hangupUncertain' | 'declineFailed'
  // v2.0-c, calling the customer
  | 'outbound.micDenied' | 'outbound.micMissing' | 'outbound.callFailed' | 'outbound.callUncertain' | 'outbound.callRefused'
  | 'outbound.callNoPermission' | 'outbound.callBusy'
  // v2.0-h, sending a ringing call to a teammate
  | 'callSent' | 'sendFailed' | 'transfer.targetUnavailable';
export type BannerErrorKey = 'micDenied' | 'micMissing';

export interface ControllerDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  getMic: () => Promise<MediaStream>;
  createSession: () => SessionLike;
  channel: ChannelLike | null;
  storage: StorageLike | null;
  notify: (key: NoticeKey) => void;
  webrtcSupported: boolean;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /** Called once by stop(), after the timers are cleared. */
  dispose?: () => void;
}

export interface SessionView {
  id: string;
  call: CallInfo;
  status: 'connecting' | 'live';
  acceptedAt: number | null;
  muted: boolean;
  held: boolean;
  quality: Quality;
  audioFailed: boolean;
}

export interface CallsSnapshot {
  enabled: boolean;
  webrtcSupported: boolean;
  /** Ringing calls this tab shows (not silenced, not live elsewhere, not answered here). */
  ringing: CallInfo[];
  sessions: SessionView[];
  lost: MineInfo[];
  busy: string[];
  bannerError: { id: string; key: BannerErrorKey } | null;
  ending: string[];
  /** v2.0-h */
  watching: WatchedInfo[];
  bridgeEnabled: boolean;
  invites: BridgeInviteInfo[];
  bridges: BridgeInfo[];
}

interface Live {
  session: SessionLike;
  view: SessionView;
  pending: boolean;
  /** Resolves when the answer request has a result (pending is false by then). */
  settled: Promise<void>;
  uncertain: boolean;
  /** The peer is connected now (it can connect before an unclear answer comes back). */
  connected: boolean;
  /** Polls up to this number started before the answer settled, so their view of this call is out of date. */
  settledPoll: number;
  lastSample: QualitySample | null;
  unsubscribe: () => void;
}

const ENDED_KEY = 'bodhinox-calls-ended';
const ENDED_CAP = 50;
const HEARTBEAT_MS = 2_000;
const HEARTBEAT_TTL_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

export class CallController {
  private readonly deps: Required<Omit<ControllerDeps, 'channel' | 'storage' | 'dispose'>> & Pick<ControllerDeps, 'channel' | 'storage' | 'dispose'>;
  private listeners = new Set<() => void>();
  private snapshot: CallsSnapshot;
  private enabled = false;
  private ringingAll: CallInfo[] = [];
  private mine: MineInfo[] = [];
  private watching: WatchedInfo[] = [];
  private bridgeEnabled = false;
  private invites: BridgeInviteInfo[] = [];
  private bridges: BridgeInfo[] = [];
  private live = new Map<string, Live>();
  private busy = new Set<string>();
  private ending = new Set<string>();
  private silenced = new Set<string>();
  /** The call being taken over: the microphone is kept until that is settled. */
  private taking: string | null = null;
  private ended: string[];
  private remote = new Map<string, number>();
  private bannerError: CallsSnapshot['bannerError'] = null;
  private stream: MediaStream | null = null;
  private interval = ACTIVE_POLL_MS;
  private pollTimer: unknown = null;
  private tickTimer: unknown = null;
  private running = false;
  private polling = 0;
  private pollCount = 0;

  constructor(deps: ControllerDeps) {
    this.deps = {
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
      ...deps,
    };
    this.ended = this.readEnded();
    this.snapshot = this.build();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): CallsSnapshot => this.snapshot;

  private emit(): void {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }

  private remoteLive(id: string): boolean {
    const until = this.remote.get(id);
    return until !== undefined && until > this.deps.now();
  }

  private build(): CallsSnapshot {
    const ended = new Set(this.ended);
    return {
      enabled: this.enabled,
      webrtcSupported: this.deps.webrtcSupported,
      ringing: this.ringingAll.filter((call) => !this.silenced.has(call.id) && !this.live.has(call.id)
        && !ended.has(call.id) && !this.remoteLive(call.id)),
      sessions: [...this.live.values()].map((entry) => entry.view),
      lost: this.mine.filter((call) => !this.live.has(call.id) && !this.busy.has(call.id)
        && !ended.has(call.id) && !this.remoteLive(call.id)),
      busy: [...this.busy],
      bannerError: this.bannerError,
      ending: [...this.ending],
      watching: this.watching.filter((call) => !this.live.has(call.id) && !this.busy.has(call.id) && !ended.has(call.id)),
      bridgeEnabled: this.bridgeEnabled,
      invites: this.invites,
      bridges: this.bridges,
    };
  }

  // ---- lifecycle -------------------------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.deps.channel) {
      this.deps.channel.onmessage = (event) => this.onChannel(event.data);
    }
    this.tickTimer = this.deps.setInterval(() => { void this.tick(); }, HEARTBEAT_MS);
    void this.poll();
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer !== null) this.deps.clearTimeout(this.pollTimer);
    if (this.tickTimer !== null) this.deps.clearInterval(this.tickTimer);
    this.pollTimer = null;
    this.tickTimer = null;
    if (this.deps.channel) {
      this.deps.channel.onmessage = null;
      this.deps.channel.close();
    }
    for (const entry of this.live.values()) { entry.unsubscribe(); entry.session.close(); }
    this.live.clear();
    this.releaseMic();
    this.deps.dispose?.();
  }

  /** The tab is shown again: ask now, not at the next timer, unless a poll is on its way or we were told to slow down. */
  wake(): void {
    if (!this.running || this.polling || this.interval > ACTIVE_POLL_MS) return;
    void this.poll();
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    if (this.pollTimer !== null) this.deps.clearTimeout(this.pollTimer);
    this.pollTimer = this.deps.setTimeout(() => { void this.poll(); }, ms);
  }

  async poll(): Promise<void> {
    this.polling++;
    try {
      await this.pollOnce();
    } finally {
      this.polling--;
    }
  }

  private async pollOnce(): Promise<void> {
    const poll = ++this.pollCount;
    let response: Response;
    try {
      response = await this.deps.fetch('/api/calls/active', { cache: 'no-store' });
    } catch {
      this.schedule(this.interval);
      return;
    }
    if (response.status === 429) {
      this.interval = Math.min(this.interval * 2, MAX_BACKOFF_MS);
      this.schedule(this.interval);
      return;
    }
    if (!response.ok) {
      this.schedule(response.status === 404 ? DISABLED_RECHECK_MS : this.interval);
      return;
    }
    const body = await response.json().catch(() => null) as
      | { enabled?: boolean; poll_ms?: number; ringing?: CallInfo[]; mine?: MineInfo[];
        watching?: WatchedInfo[]; bridge_enabled?: boolean; invites?: BridgeInviteInfo[]; bridges?: BridgeInfo[] } | null;
    if (!body?.enabled) {
      this.enabled = false;
      this.ringingAll = [];
      this.mine = [];
      this.watching = [];
      this.bridgeEnabled = false;
      this.invites = [];
      this.bridges = [];
      this.emit();
      this.schedule(DISABLED_RECHECK_MS);
      return;
    }
    this.enabled = true;
    this.interval = typeof body.poll_ms === 'number' && body.poll_ms >= 1_000 ? body.poll_ms : ACTIVE_POLL_MS;
    this.ringingAll = Array.isArray(body.ringing) ? body.ringing : [];
    this.mine = Array.isArray(body.mine) ? body.mine : [];
    this.watching = Array.isArray(body.watching) ? body.watching : [];
    this.bridgeEnabled = body.bridge_enabled === true;
    this.invites = Array.isArray(body.invites) ? body.invites : [];
    this.bridges = Array.isArray(body.bridges) ? body.bridges : [];
    this.reconcile(poll);
    this.emit();
    this.schedule(this.interval);
  }

  /** Server view vs. local sessions: go live when the server says so; close a session the server no longer has. */
  private reconcile(poll: number): void {
    const mine = new Map(this.mine.map((call) => [call.id, call]));
    for (const [id, entry] of this.live) {
      if (entry.pending || poll <= entry.settledPoll) continue;
      const server = mine.get(id);
      if (server?.status === 'live' && entry.view.status !== 'live') {
        entry.view = { ...entry.view, status: 'live', acceptedAt: server.accepted_at ? Date.parse(server.accepted_at) : this.deps.now() };
      } else if (!server && !(entry.uncertain && this.ringingAll.some((call) => call.id === id))) {
        // An unclear answer that never reached the server leaves the call ringing: keep the session until it ends.
        this.finish(id, 'callEnded');
      }
    }
  }

  private async tick(): Promise<void> {
    const ids = [...this.live.keys()];
    if (this.deps.channel && ids.length) {
      try { this.deps.channel.postMessage({ type: 'live', ids }); } catch { /* channel closed */ }
    }
    let changed = false;
    for (const entry of this.live.values()) {
      const sample = await entry.session.sampleQuality();
      if (!sample) continue;
      const quality = assessQuality(entry.lastSample, sample);
      entry.lastSample = sample;
      if (quality !== entry.view.quality) {
        entry.view = { ...entry.view, quality };
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  private onChannel(data: unknown): void {
    const message = data as { type?: unknown; ids?: unknown };
    if (message?.type !== 'live' || !Array.isArray(message.ids)) return;
    const until = this.deps.now() + HEARTBEAT_TTL_MS;
    for (const id of message.ids) if (typeof id === 'string') this.remote.set(id, until);
    this.emit();
  }

  // ---- ended ids -------------------------------------------------------------------------------------------

  private readEnded(): string[] {
    try {
      const raw = this.deps.storage?.getItem(ENDED_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string').slice(-ENDED_CAP) : [];
    } catch {
      return [];
    }
  }

  private markEnded(id: string): void {
    if (!this.ended.includes(id)) this.ended = [...this.ended, id].slice(-ENDED_CAP);
    try { this.deps.storage?.setItem(ENDED_KEY, JSON.stringify(this.ended)); } catch { /* storage full or blocked */ }
  }

  // ---- microphone ------------------------------------------------------------------------------------------

  private async mic(): Promise<MediaStreamTrack> {
    const current = this.stream?.getAudioTracks().find((track) => track.readyState === 'live');
    if (current) return current;
    this.stream = await this.deps.getMic();
    const track = this.stream.getAudioTracks()[0];
    if (!track) {
      this.releaseMic();
      throw Object.assign(new Error('no microphone'), { name: 'NotFoundError' });
    }
    return track;
  }

  /** The microphone for a ringing call; refused or missing = the message on that call, and null. */
  private async micFor(id: string): Promise<MediaStreamTrack | null> {
    try {
      return await this.mic();
    } catch (error) {
      const name = (error as { name?: string })?.name;
      this.bannerError = { id, key: name === 'NotAllowedError' || name === 'SecurityError' ? 'micDenied' : 'micMissing' };
      return null;
    }
  }

  private releaseMic(): void {
    if (this.live.size || this.busy.size || this.taking) return;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }

  // ---- actions ---------------------------------------------------------------------------------------------

  private callInfo(id: string): CallInfo | undefined {
    return this.ringingAll.find((call) => call.id === id);
  }

  /** Close this tab's side of a call; the call itself may go on (the next poll decides what is shown). */
  private closeLocal(id: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    entry.unsubscribe();
    entry.session.close();
    this.live.delete(id);
    this.releaseMic();
  }

  /** The call is over: close our side and never show it again in this tab. */
  private finish(id: string, notice?: NoticeKey): void {
    this.closeLocal(id);
    this.markEnded(id);
    this.ringingAll = this.ringingAll.filter((call) => call.id !== id);
    this.mine = this.mine.filter((call) => call.id !== id);
    if (notice) this.deps.notify(notice);
  }

  /** A 409 on claim or decline: the call is over, or a teammate holds it. */
  private async conflictNotice(response: Response): Promise<NoticeKey> {
    const body = await response.json().catch(() => null) as { code?: string } | null;
    return body?.code === 'ended' ? 'callEnded' : 'teammateAnswering';
  }

  async answer(id: string): Promise<void> {
    const call = this.callInfo(id);
    if (!call || this.busy.has(id) || this.live.has(id) || this.live.size >= MAX_SESSIONS || !this.deps.webrtcSupported) return;
    this.busy.add(id);
    this.bannerError = null;
    this.emit();
    const done = () => { this.busy.delete(id); this.releaseMic(); this.emit(); };

    const track = await this.micFor(id);
    if (!track) {
      done();
      return;
    }

    let claim: Response;
    try {
      claim = await this.deps.fetch(`/api/calls/${id}/claim`, { method: 'POST' });
    } catch {
      this.deps.notify('answerFailed');
      done();
      return;
    }
    if (claim.status === 409) {
      this.ringingAll = this.ringingAll.filter((c) => c.id !== id);
      this.deps.notify(await this.conflictNotice(claim));
      done();
      return;
    }
    const offer = claim.ok ? await claim.json().catch(() => null) as { sdp_offer?: string; ice_servers?: RTCIceServer[] } | null : null;
    if (!offer?.sdp_offer) {
      this.deps.notify('answerFailed');
      done();
      return;
    }

    // A second call holds the live one; nothing resumes automatically.
    for (const entry of this.live.values()) {
      if (!entry.view.held) {
        entry.session.setHeld(true);
        entry.view = { ...entry.view, held: true };
      }
    }

    const session = this.deps.createSession();
    let answerSdp: string;
    try {
      answerSdp = await session.start(offer.sdp_offer, Array.isArray(offer.ice_servers) ? offer.ice_servers : [], track);
    } catch {
      session.close();
      await this.deps.fetch(`/api/calls/${id}/claim`, { method: 'DELETE' }).catch(() => null);
      this.deps.notify('answerFailed');
      done();
      return;
    }

    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const entry: Live = {
      session, pending: true, settled, uncertain: false, connected: false, settledPoll: 0, lastSample: null, unsubscribe: () => {},
      view: { id, call, status: 'connecting', acceptedAt: null, muted: false, held: false, quality: 'good', audioFailed: false },
    };
    entry.unsubscribe = session.onState((state) => {
      if (!this.live.has(id)) return;
      entry.connected = state === 'connected';
      if (state === 'connected' && entry.uncertain && entry.view.status === 'connecting') {
        entry.view = { ...entry.view, status: 'live', acceptedAt: this.deps.now() };
      }
      if (state === 'failed') entry.view = { ...entry.view, audioFailed: true };
      if (state === 'connected' && entry.view.audioFailed) entry.view = { ...entry.view, audioFailed: false };
      this.emit();
    });
    this.live.set(id, entry);
    this.emit();

    let response: Response | null = null;
    try {
      response = await this.deps.fetch(`/api/calls/${id}/answer`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sdp: answerSdp }),
      });
    } catch {
      response = null;
    }
    entry.pending = false;
    entry.settledPoll = this.pollCount;
    settle();
    if (this.live.get(id) !== entry || this.ending.has(id)) {
      // Ended here while the answer was on its way: End tells the server and the member.
      done();
      return;
    }
    if (response === null || response.status === 202 || response.status >= 500) {
      // Unclear: never re-posted. Goes live here if the audio connects; the server settles it.
      entry.uncertain = true;
      if (entry.connected) entry.view = { ...entry.view, status: 'live', acceptedAt: this.deps.now() };
      this.deps.notify('answerUncertain');
      done();
      return;
    }
    const body = await response.json().catch(() => null) as { status?: string; accepted_at?: string; code?: string } | null;
    if (response.ok && body?.status === 'accepted') {
      entry.view = { ...entry.view, status: 'live', acceptedAt: body.accepted_at ? Date.parse(body.accepted_at) : this.deps.now() };
      done();
      return;
    }
    if (response.ok || body?.code === 'ended') {
      this.finish(id, 'callEnded');
      done();
      return;
    }
    // Not answered, and not over: it may ring here again. A claim the server still holds for us is given back.
    this.closeLocal(id);
    this.deps.notify('answerFailed');
    if (response.status !== 409 || body?.code === 'disconnected') {
      await this.deps.fetch(`/api/calls/${id}/claim`, { method: 'DELETE' }).catch(() => null);
    }
    done();
  }

  /**
   * v2.0-c: call the customer of a chat. One call at a time: refused here while another is open. The id is made here so
   * the call is known before Meta answers; nothing is ever posted twice.
   */
  async placeCall(conversationId: string, info: Pick<CallInfo, 'contact' | 'number'>, iceServers: RTCIceServer[]): Promise<void> {
    if (this.live.size || this.busy.size || !this.running) return;
    if (!this.deps.webrtcSupported) { this.deps.notify('outbound.callFailed'); return; }
    const id = crypto.randomUUID();
    this.busy.add(id);
    this.emit();
    const done = () => { this.busy.delete(id); this.releaseMic(); this.emit(); };

    let track: MediaStreamTrack;
    try {
      track = await this.mic();
    } catch (error) {
      const name = (error as { name?: string })?.name;
      this.deps.notify(name === 'NotAllowedError' || name === 'SecurityError' ? 'outbound.micDenied' : 'outbound.micMissing');
      done();
      return;
    }
    // Another call was answered here, or the page was left, while the browser asked for the microphone.
    if (this.live.size || !this.running) { done(); return; }

    const session = this.deps.createSession();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const call: CallInfo = { ...info, id, started_at: new Date(this.deps.now()).toISOString(), conversation_id: conversationId, direction: 'outbound' };
    const entry: Live = {
      session, pending: true, settled, uncertain: false, connected: false, settledPoll: 0, lastSample: null, unsubscribe: () => {},
      view: { id, call, status: 'connecting', acceptedAt: null, muted: false, held: false, quality: 'good', audioFailed: false },
    };
    entry.unsubscribe = session.onState((state) => {
      if (!this.live.has(id) || (state !== 'failed' && state !== 'connected')) return;
      entry.view = { ...entry.view, audioFailed: state === 'failed' };
      this.emit();
    });
    this.live.set(id, entry);
    this.emit();

    let offer: string | null = null;
    try {
      offer = await session.startOutbound(iceServers, track);
    } catch {
      offer = null;
    }
    const gone = () => this.live.get(id) !== entry || this.ending.has(id);
    if (offer === null || gone()) {
      // Nothing was sent. When End was pressed, end() tells the server and closes our side.
      entry.pending = false;
      settle();
      if (!gone()) this.finish(id, 'outbound.callFailed');
      done();
      return;
    }

    let response: Response | null = null;
    try {
      response = await this.deps.fetch('/api/calls', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ call_id: id, conversation_id: conversationId, sdp_offer: offer }),
      });
    } catch {
      response = null;
    }
    entry.pending = false;
    entry.settledPoll = this.pollCount;
    settle();
    if (gone()) { done(); return; }
    if (response?.status === 201) {
      done();
      await this.awaitAnswer(id, entry);
      return;
    }
    if (response === null || response.status === 202 || response.status >= 500) {
      // Unclear: never re-posted. If the server has it open, the lost-call bar offers End.
      this.closeLocal(id);
      this.deps.notify('outbound.callUncertain');
      done();
      return;
    }
    const body = await response.json().catch(() => null) as { code?: string } | null;
    this.finish(id, body?.code === 'no_permission' ? 'outbound.callNoPermission' : body?.code === 'busy' ? 'outbound.callBusy' : 'outbound.callRefused');
    done();
  }

  /** Asks for Meta's SDP answer until it is there, and applies it once. The active poll takes the call live and ends it. */
  private async awaitAnswer(id: string, entry: Live): Promise<void> {
    const open = () => this.live.get(id) === entry && !this.ending.has(id);
    const deadline = this.deps.now() + DIAL_TIMEOUT_SECONDS * 1000;
    while (open() && this.deps.now() < deadline) {
      const response = await this.deps.fetch(`/api/calls/${id}/session`, { cache: 'no-store' }).catch(() => null);
      const body = response?.ok ? await response.json().catch(() => null) as { status?: string; sdp_answer?: string | null } | null : null;
      if (!open()) return;
      if (body?.sdp_answer) {
        try {
          await entry.session.applyAnswer(body.sdp_answer);
        } catch {
          if (!open()) return;
          this.deps.notify('outbound.callFailed');
          await this.end(id);
        }
        return;
      }
      if (response?.status === 404 || (body?.status && body.status !== 'dialing' && body.status !== 'accepted')) {
        this.finish(id, 'callEnded');
        this.emit();
        return;
      }
      await new Promise<void>((resolve) => { this.deps.setTimeout(resolve, CALL_SESSION_POLL_MS); });
    }
  }

  async decline(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.emit();
    try {
      const response = await this.deps.fetch(`/api/calls/${id}/reject`, { method: 'POST' });
      if (response.ok) this.finish(id);
      else if (response.status === 409) {
        this.ringingAll = this.ringingAll.filter((c) => c.id !== id);
        this.deps.notify(await this.conflictNotice(response));
      } else this.deps.notify('declineFailed');
    } catch {
      this.deps.notify('declineFailed');
    }
    this.busy.delete(id);
    this.emit();
  }

  /** v2.0-h: let a ringing call ring for these teammates instead. */
  async redirect(id: string, userIds: string[]): Promise<void> {
    if (await this.postRedirect(id, { user_ids: userIds })) {
      this.ringingAll = this.ringingAll.filter((c) => c.id !== id);
      this.deps.notify('callSent');
    }
    this.emit();
  }

  /**
   * v2.0-h, owner and admin: take a call that rings for someone else, and answer it. Microphone first: without one the call
   * would stop ringing for the member who can answer it.
   */
  async takeOver(id: string): Promise<void> {
    const watched = this.watching.find((call) => call.id === id);
    if (!watched || this.taking || this.live.size >= MAX_SESSIONS || !this.deps.webrtcSupported) return;
    this.taking = id;
    this.bannerError = null;
    this.emit();
    if (await this.micFor(id) && await this.postRedirect(id, { take: true })) {
      await this.poll();
      // An admin who is not shown as online does not ring for it, but asked for it all the same.
      if (!this.callInfo(id)) this.ringingAll = [...this.ringingAll, watched];
      await this.answer(id);
    }
    this.taking = null;
    this.releaseMic();
    this.emit();
  }

  private async postRedirect(id: string, body: { user_ids: string[] } | { take: true }): Promise<boolean> {
    if (this.busy.has(id)) return false;
    this.busy.add(id);
    this.emit();
    const response = await this.deps.fetch(`/api/calls/${id}/redirect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => null);
    this.busy.delete(id);
    if (!response?.ok) {
      const code = response?.status === 409 ? (await response.json().catch(() => null) as { code?: string } | null)?.code : undefined;
      this.deps.notify(code === 'ended' ? 'callEnded' : code === 'claimed' ? 'teammateAnswering'
        : code === 'target_unavailable' ? 'transfer.targetUnavailable' : 'sendFailed');
    }
    this.emit();
    return response?.ok === true;
  }

  silence(id: string): void {
    this.silenced.add(id);
    if (this.bannerError?.id === id) this.bannerError = null;
    this.emit();
  }

  async end(id: string): Promise<void> {
    if (this.ending.has(id)) return;
    this.ending.add(id);
    this.emit();
    const entry = this.live.get(id);
    if (entry?.pending) {
      entry.unsubscribe();
      entry.session.close();
      await entry.settled;
    }
    let status: number | null = null;
    try {
      status = (await this.deps.fetch(`/api/calls/${id}/hangup`, { method: 'POST' })).status;
    } catch {
      status = null;
    }
    this.ending.delete(id);
    // 404: this member no longer holds the call (the accept was refused or the claim taken over), so nothing is open.
    if (status === 404 || (status !== null && status >= 200 && status < 300 && status !== 202)) {
      this.finish(id);
    } else {
      // Unclear: close our side; the server still has it open, so the lost-call bar offers End again.
      this.closeLocal(id);
      this.deps.notify('hangupUncertain');
    }
    this.emit();
  }

  toggleMute(id: string): void {
    const entry = this.live.get(id);
    if (entry) this.setMuted(id, !entry.view.muted);
  }

  /** Mutes or unmutes a call of this tab and says what it was before (v2.0-h: a hand-over mutes, its end restores). */
  setMuted(id: string, muted: boolean): boolean {
    const entry = this.live.get(id);
    if (!entry) return false;
    const before = entry.view.muted;
    entry.session.setMuted(muted);
    entry.view = { ...entry.view, muted };
    this.emit();
    return before;
  }

  /** Hold or resume; resuming a held call holds the other one (swap). */
  toggleHold(id: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    const held = !entry.view.held;
    if (!held) {
      for (const [otherId, other] of this.live) {
        if (otherId !== id && !other.view.held) {
          other.session.setHeld(true);
          other.view = { ...other.view, held: true };
        }
      }
    }
    entry.session.setHeld(held);
    entry.view = { ...entry.view, held };
    this.emit();
  }

  /** Tab closing: hang up (keepalive) every call this tab holds or is answering. */
  pagehide(): void {
    for (const id of new Set([...this.live.keys(), ...this.busy])) {
      void this.deps.fetch(`/api/calls/${id}/hangup`, { method: 'POST', keepalive: true }).catch(() => null);
    }
  }

  /** The session of a call this tab holds (v2.0-e, the recorder). */
  sessionFor(id: string): SessionLike | undefined {
    return this.live.get(id)?.session;
  }
}

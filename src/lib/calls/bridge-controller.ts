/**
 * Browser side of a teammate joining a live call (v2.0-h). Plain class, every dependency injected;
 * src/components/calls/use-call-bridge.ts wires the browser in and feeds it every snapshot of the call controller.
 *
 * - Host (this tab holds the call): invites a teammate, answers their offer once with the mix made for them, and from the
 *   moment they are connected sends the customer the mix of both. Hand-over mutes this call (so a recording does not hear
 *   the microphone either) until the bridge ends; the tab must stay open. Putting the call on hold to take another one keeps
 *   the teammate connected to the customer; this member then hears neither.
 * - Guest: microphone first (refused = a message, nothing sent), listen only until they choose to talk or the call is handed
 *   to them. One bridge at a time, and never beside a call of their own.
 * - Nothing is posted twice on an unclear result, except "live", which changes nothing when repeated.
 * - The bridge ends here when it is gone from the server, the call's session is gone, the connection fails, or (guest) the
 *   member answers a call of their own. The host is then back on the call with the microphone as it was.
 */
import type { BridgeMixer } from './audio-mixer';
import type { BannerErrorKey, BridgeInviteInfo, CallInfo, CallsSnapshot, NoticeKey, SessionLike } from './call-controller';
import { BRIDGE_INVITE_TTL_SECONDS, BRIDGE_JOIN_TTL_SECONDS, BRIDGE_POLL_MS } from './limits';

export interface PeerLike {
  offer(iceServers: RTCIceServer[], mic: MediaStreamTrack): Promise<string>;
  answer(offerSdp: string, iceServers: RTCIceServer[], mix: MediaStreamTrack): Promise<string>;
  applyAnswer(answerSdp: string): Promise<void>;
  setListenOnly(listenOnly: boolean): void;
  /** Host: do not play the teammate here (the call is on hold). */
  setSilent(silent: boolean): void;
  readonly remote: MediaStream | null;
  onState(listener: (state: RTCPeerConnectionState) => void): () => void;
  close(): void;
}

export type BridgeNotice = NoticeKey
  | 'bridge.expired' | 'bridge.declined' | 'bridge.failed' | 'bridge.busy' | 'bridge.teammateLeft' | 'bridge.youLead' | 'bridge.ended';

export interface BridgeDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  getMic: () => Promise<MediaStream>;
  createPeer: () => PeerLike;
  createMixer: (mic: MediaStreamTrack, customer: MediaStream) => Promise<BridgeMixer>;
  sessionFor: (callId: string) => SessionLike | undefined;
  /** Mutes or unmutes a call of this tab and returns what it was before. */
  setMuted: (callId: string, muted: boolean) => boolean;
  /** The teammate's voice for the call's recording, if there is one. */
  recordGuest: (callId: string, stream: MediaStream) => void;
  notify: (key: BridgeNotice) => void;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface Teammate { id: string; name: string | null }
export interface HostView { bridgeId: string; peer: Teammate; status: 'inviting' | 'connecting' | 'joined'; handedOver: boolean }
export interface GuestView { bridgeId: string; call: CallInfo; joinedAt: number | null; listenOnly: boolean; owner: boolean; ending: boolean }
export interface BridgeView {
  /** By call id: the calls of this tab with a teammate invited or on them. */
  hosting: Record<string, HostView>;
  guest: GuestView | null;
  /** The invite being accepted (asking for the microphone). */
  joining: string | null;
  error: { bridgeId: string; key: BannerErrorKey } | null;
  /** Invites already answered here, hidden until the server drops them. */
  handled: string[];
}
export type BridgeSnapshot = Pick<CallsSnapshot, 'sessions' | 'bridges'>;

interface Host { callId: string; view: HostView; peer: PeerLike | null; mixer: BridgeMixer | null; seen: boolean; closed: boolean; mutedBefore: boolean }
interface Guest { view: GuestView; peer: PeerLike; mic: MediaStream; seen: boolean; closed: boolean }
interface ServerSession { status?: string; sdp_offer?: string | null; sdp_answer?: string | null }

export const EMPTY_BRIDGE: BridgeView = { hosting: {}, guest: null, joining: null, error: null, handled: [] };

const LIVE_ATTEMPTS = 3;
const GRACE_MS = 10_000;
const over = (session: ServerSession | null) => session !== null && !['invited', 'joining', 'answered', 'live'].includes(session.status ?? '');

export class BridgeController {
  private readonly now: () => number;
  private listeners = new Set<() => void>();
  private view: BridgeView = EMPTY_BRIDGE;
  private hosts = new Map<string, Host>();
  private inviting = new Set<string>();
  private guest: Guest | null = null;
  private joining: string | null = null;
  private error: BridgeView['error'] = null;
  private handled: string[] = [];
  private ownCalls = 0;

  constructor(private readonly deps: BridgeDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getView = (): BridgeView => this.view;

  private emit(): void {
    this.view = {
      hosting: Object.fromEntries([...this.hosts].map(([id, host]) => [id, host.view])),
      guest: this.guest?.view ?? null, joining: this.joining, error: this.error, handled: this.handled,
    };
    for (const listener of this.listeners) listener();
  }

  // ---- requests --------------------------------------------------------------------------------------------

  private post(path: string, body?: unknown, init: RequestInit = {}): Promise<Response | null> {
    return this.deps.fetch(`/api/calls/${path}`, {
      method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), ...init,
    }).catch(() => null);
  }

  private async ice(bridgeId: string): Promise<RTCIceServer[]> {
    const response = await this.post(`bridges/${bridgeId}/ice`);
    const body = response?.ok ? await response.json().catch(() => null) as { ice_servers?: RTCIceServer[] } | null : null;
    if (!Array.isArray(body?.ice_servers)) throw new Error('no ice servers');
    return body.ice_servers;
  }

  /** Where the bridge stands; null when that is not known right now. */
  private async session(bridgeId: string): Promise<ServerSession | null> {
    const response = await this.deps.fetch(`/api/calls/bridges/${bridgeId}/session`, { cache: 'no-store' }).catch(() => null);
    if (response?.status === 404) return { status: 'ended' };
    return response?.ok ? await response.json().catch(() => null) as ServerSession | null : null;
  }

  // ---- host ------------------------------------------------------------------------------------------------

  async invite(callId: string, peer: Teammate): Promise<void> {
    if (this.hosts.has(callId) || this.inviting.has(callId) || !this.deps.sessionFor(callId)) return;
    this.inviting.add(callId);
    const response = await this.post(`${callId}/bridge`, { user_id: peer.id });
    this.inviting.delete(callId);
    const body = await response?.json().catch(() => null) as { bridge_id?: string; code?: string } | null | undefined;
    if (!response?.ok || !body?.bridge_id) {
      this.deps.notify(body?.code === 'target_unavailable' ? 'transfer.targetUnavailable' : body?.code === 'bridge_exists' ? 'bridge.busy' : 'bridge.failed');
      return;
    }
    const host: Host = {
      callId, view: { bridgeId: body.bridge_id, peer, status: 'inviting', handedOver: false }, peer: null, mixer: null, seen: false, closed: false,
      mutedBefore: false,
    };
    this.hosts.set(callId, host);
    this.emit();
    await this.awaitGuest(host);
  }

  private async awaitGuest(host: Host): Promise<void> {
    const deadline = this.now() + (BRIDGE_INVITE_TTL_SECONDS + BRIDGE_JOIN_TTL_SECONDS) * 1000 + GRACE_MS;
    while (!host.closed) {
      const session = await this.session(host.view.bridgeId);
      if (host.closed) return;
      if (over(session) || this.now() > deadline) {
        this.closeHost(host, { leave: !over(session), notice: session?.status === 'declined' ? 'bridge.declined' : 'bridge.expired' });
        return;
      }
      if (session?.status === 'joining' && session.sdp_offer) {
        await this.answerGuest(host, session.sdp_offer);
        return;
      }
      await this.deps.sleep(BRIDGE_POLL_MS);
    }
  }

  /** The guest's offer is answered once, with the mix made for them. Any failure closes the bridge; the call goes on. */
  private async answerGuest(host: Host, offer: string): Promise<void> {
    host.view = { ...host.view, status: 'connecting' };
    this.emit();
    try {
      const iceServers = await this.ice(host.view.bridgeId);
      const sources = this.deps.sessionFor(host.callId)?.recordingSources?.();
      if (!sources?.local || !sources.remote) throw new Error('no call audio');
      const mixer = await this.deps.createMixer(sources.local, sources.remote);
      if (host.closed) { mixer.close(); return; }
      host.mixer = mixer;
      const peer = this.deps.createPeer();
      host.peer = peer;
      peer.onState((state) => { void this.onHostPeer(host, state); });
      const answer = await peer.answer(offer, iceServers, mixer.toGuestTrack);
      if (host.closed) return;
      const response = await this.post(`bridges/${host.view.bridgeId}/answer`, { sdp_answer: answer });
      if (!response?.ok) throw new Error('answer refused');
    } catch {
      this.closeHost(host, { leave: true, notice: 'bridge.failed' });
    }
  }

  private async onHostPeer(host: Host, state: RTCPeerConnectionState): Promise<void> {
    if (host.closed) return;
    if (state === 'failed' || state === 'closed') {
      this.closeHost(host, { leave: true, notice: 'bridge.teammateLeft' });
      return;
    }
    const remote = host.peer?.remote;
    if (state !== 'connected' || host.view.status === 'joined' || !host.mixer || !remote) return;
    host.view = { ...host.view, status: 'joined' };
    host.mixer.setGuest(remote);
    try {
      await this.deps.sessionFor(host.callId)?.setOutgoingTrack?.(host.mixer.toCustomerTrack);
    } catch {
      this.closeHost(host, { leave: true, notice: 'bridge.failed' });
      return;
    }
    if (host.closed) {
      // Closed while the track was being replaced: make sure the customer hears the microphone again.
      void this.deps.sessionFor(host.callId)?.setOutgoingTrack?.(null).catch(() => undefined);
      return;
    }
    this.deps.recordGuest(host.callId, remote);
    this.emit();
  }

  async handOver(callId: string): Promise<void> {
    const host = this.hosts.get(callId);
    if (!host || host.view.status !== 'joined' || host.view.handedOver) return;
    const response = await this.post(`${callId}/bridge/handover`);
    if (host.closed) return;
    // Unclear: the next active poll says whether it was handed over.
    if (response?.ok) this.markHandedOver(host);
    else this.deps.notify('bridge.failed');
  }

  private markHandedOver(host: Host): void {
    if (host.view.handedOver) return;
    host.mixer?.setHandedOver(true);
    host.mutedBefore = this.deps.setMuted(host.callId, true);
    host.view = { ...host.view, handedOver: true };
    this.emit();
  }

  /** Cancel the invite, or take the teammate off the call. */
  remove(callId: string): void {
    const host = this.hosts.get(callId);
    if (host) this.closeHost(host, { leave: true });
  }

  private closeHost(host: Host, { leave, notice }: { leave: boolean; notice?: BridgeNotice }): void {
    if (host.closed) return;
    host.closed = true;
    this.hosts.delete(host.callId);
    if (host.view.handedOver) this.deps.setMuted(host.callId, host.mutedBefore);
    // Back to the microphone before the mix goes away, so the customer is not cut off in between.
    void Promise.resolve(this.deps.sessionFor(host.callId)?.setOutgoingTrack?.(null)).catch(() => undefined).then(() => host.mixer?.close());
    host.peer?.close();
    if (leave) void this.post(`bridges/${host.view.bridgeId}/leave`);
    if (notice) this.deps.notify(notice);
    this.emit();
  }

  // ---- guest -----------------------------------------------------------------------------------------------

  async join(invite: BridgeInviteInfo): Promise<void> {
    if (this.guest || this.joining) return;
    if (this.ownCalls) { this.deps.notify('bridge.busy'); return; }
    this.joining = invite.bridge_id;
    this.error = null;
    this.emit();
    let mic: MediaStream;
    let track: MediaStreamTrack | undefined;
    try {
      mic = await this.deps.getMic();
      track = mic.getAudioTracks()[0];
      if (!track) throw new Error('no microphone');
    } catch (error) {
      const name = (error as { name?: string })?.name;
      this.error = { bridgeId: invite.bridge_id, key: name === 'NotAllowedError' || name === 'SecurityError' ? 'micDenied' : 'micMissing' };
      this.joining = null;
      this.emit();
      return;
    }
    const peer = this.deps.createPeer();
    const guest: Guest = {
      view: { bridgeId: invite.bridge_id, call: invite.call, joinedAt: null, listenOnly: true, owner: false, ending: false },
      peer, mic, seen: false, closed: false,
    };
    this.guest = guest;
    this.joining = null;
    this.handled = [...this.handled, invite.bridge_id];
    peer.onState((state) => {
      if (guest.closed) return;
      if (state === 'failed' || state === 'closed') this.closeGuest(guest, { leave: true, notice: 'bridge.failed' });
      else if (state === 'connected' && guest.view.joinedAt === null) this.patchGuest(guest, { joinedAt: this.now() });
    });
    this.emit();
    try {
      const offer = await peer.offer(await this.ice(invite.bridge_id), track);
      if (guest.closed) return;
      const response = await this.post(`bridges/${invite.bridge_id}/join`, { sdp_offer: offer });
      if (guest.closed) return;
      if (response?.status === 409 || response?.status === 404) {
        this.closeGuest(guest, { leave: false, notice: 'bridge.expired' });
        return;
      }
      if (!response?.ok) throw new Error('join refused');
      await this.awaitHost(guest);
    } catch {
      this.closeGuest(guest, { leave: true, notice: 'bridge.failed' });
    }
  }

  /** Asks for the host's answer until it is there, and applies it once. */
  private async awaitHost(guest: Guest): Promise<void> {
    const { bridgeId } = guest.view;
    const deadline = this.now() + BRIDGE_JOIN_TTL_SECONDS * 1000 + GRACE_MS;
    while (!guest.closed) {
      const session = await this.session(bridgeId);
      if (guest.closed) return;
      if (over(session) || this.now() > deadline) {
        this.closeGuest(guest, { leave: !over(session), notice: 'bridge.failed' });
        return;
      }
      if (session?.sdp_answer) {
        await guest.peer.applyAnswer(session.sdp_answer);
        for (let attempt = 1; attempt <= LIVE_ATTEMPTS && !guest.closed; attempt++) {
          const response = await this.post(`bridges/${bridgeId}/live`);
          if (response && response.status < 500 && response.status !== 429) return;
          await this.deps.sleep(BRIDGE_POLL_MS);
        }
        return;
      }
      await this.deps.sleep(BRIDGE_POLL_MS);
    }
  }

  async decline(invite: BridgeInviteInfo): Promise<void> {
    this.handled = [...this.handled, invite.bridge_id];
    this.emit();
    await this.post(`bridges/${invite.bridge_id}/leave`);
  }

  toggleListenOnly(): void {
    if (!this.guest) return;
    const listenOnly = !this.guest.view.listenOnly;
    this.guest.peer.setListenOnly(listenOnly);
    this.patchGuest(this.guest, { listenOnly });
  }

  leave(): void {
    if (this.guest) this.closeGuest(this.guest, { leave: true });
  }

  /** The call was handed to this member: end it for everyone. Asked once per press. */
  async endCall(): Promise<void> {
    const guest = this.guest;
    if (!guest?.view.owner || guest.view.ending) return;
    this.patchGuest(guest, { ending: true });
    const status = (await this.post(`bridges/${guest.view.bridgeId}/hangup`))?.status ?? null;
    if (guest.closed) return;
    if (status === 200 || status === 404) {
      this.closeGuest(guest, { leave: false });
      return;
    }
    this.patchGuest(guest, { ending: false });
    this.deps.notify('hangupUncertain');
  }

  private patchGuest(guest: Guest, patch: Partial<GuestView>): void {
    guest.view = { ...guest.view, ...patch };
    this.emit();
  }

  private closeGuest(guest: Guest, { leave, notice }: { leave: boolean; notice?: BridgeNotice }): void {
    if (guest.closed) return;
    guest.closed = true;
    if (this.guest === guest) this.guest = null;
    guest.peer.close();
    guest.mic.getTracks().forEach((track) => track.stop());
    if (leave) void this.post(`bridges/${guest.view.bridgeId}/leave`);
    if (notice) this.deps.notify(notice);
    this.emit();
  }

  // ---- following the call controller -----------------------------------------------------------------------

  /** Called with every new snapshot. A bridge counts as gone only after the server has listed it once. */
  sync(snapshot: BridgeSnapshot): void {
    this.ownCalls = snapshot.sessions.length;
    const listed = new Map(snapshot.bridges.map((bridge) => [bridge.bridge_id, bridge]));
    const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]));
    for (const host of [...this.hosts.values()]) {
      const bridge = listed.get(host.view.bridgeId);
      host.peer?.setSilent(sessions.get(host.callId)?.held === true);
      if (!sessions.has(host.callId)) this.closeHost(host, { leave: true });
      else if (bridge) {
        host.seen = true;
        if (bridge.handed_over) this.markHandedOver(host);
      // Before the hand-shake awaitGuest sees the end itself, and knows why.
      } else if (host.seen && host.peer) this.closeHost(host, { leave: false, notice: 'bridge.teammateLeft' });
    }
    const guest = this.guest;
    if (!guest) return;
    const bridge = listed.get(guest.view.bridgeId);
    if (sessions.size) this.closeGuest(guest, { leave: true });
    else if (bridge) {
      guest.seen = true;
      if (bridge.handed_over && !guest.view.owner) {
        guest.peer.setListenOnly(false);
        this.patchGuest(guest, { owner: true, listenOnly: false });
        this.deps.notify('bridge.youLead');
      }
    } else if (guest.seen) this.closeGuest(guest, { leave: false, notice: 'bridge.ended' });
  }

  /** Tab closing: the guest leaves (keepalive). The host's calls are hung up by the call controller. */
  pagehide(): void {
    if (this.guest) void this.post(`bridges/${this.guest.view.bridgeId}/leave`, undefined, { keepalive: true });
  }

  stop(): void {
    for (const host of [...this.hosts.values()]) this.closeHost(host, { leave: true });
    if (this.guest) this.closeGuest(this.guest, { leave: true });
  }
}

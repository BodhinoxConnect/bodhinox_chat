/**
 * One WebRTC leg of a WhatsApp call in the browser (v2.0-b). Answers Meta's SDP offer without trickle ICE: the
 * answer is returned once ICE gathering completes, or after GATHER_TIMEOUT_MS with what was gathered so far.
 * The microphone track is cloned per session so muting or holding one call never touches another. Hold is local
 * (microphone off and the caller's audio muted); there is no renegotiation. No network requests in this file.
 * v2.0-c: startOutbound makes the offer for a call we place, applyAnswer takes Meta's answer to it.
 * v2.0-h: setOutgoingTrack sends a mix (a teammate on the call) instead of the microphone, without renegotiation.
 */
import { readQualitySample, type QualitySample } from './quality';

export const GATHER_TIMEOUT_MS = 3_000;

export interface AudioSink {
  srcObject: MediaProvider | null;
  muted: boolean;
  autoplay: boolean;
  play(): Promise<void> | void;
  pause(): void;
}

export interface CallSessionOptions {
  createPeer: (config: RTCConfiguration) => RTCPeerConnection;
  createAudio?: () => AudioSink;
  gatherTimeoutMs?: number;
}

export type PeerState = RTCPeerConnectionState;

export class CallSession {
  private pc: RTCPeerConnection | null = null;
  private track: MediaStreamTrack | null = null;
  private sender: RTCRtpSender | null = null;
  private readonly audio: AudioSink | null;
  private listeners = new Set<(state: PeerState) => void>();
  private closed = false;
  private _muted = false;
  private _held = false;
  private remoteStream: MediaStream | null = null;

  constructor(private readonly options: CallSessionOptions) {
    this.audio = options.createAudio ? options.createAudio() : null;
  }

  get muted(): boolean { return this._muted; }
  get held(): boolean { return this._held; }

  /** The peer of either direction: plays the other side, keeps its stream for the recorder and reports its state. */
  private openPeer(iceServers: RTCIceServer[]): RTCPeerConnection {
    const pc = this.options.createPeer({ iceServers });
    this.pc = pc;
    pc.ontrack = (event) => {
      this.remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      if (!this.audio) return;
      this.audio.srcObject = this.remoteStream;
      this.audio.autoplay = true;
      this.audio.muted = this._held;
      void Promise.resolve(this.audio.play()).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      for (const listener of this.listeners) listener(pc.connectionState);
    };
    return pc;
  }

  /** Applies the offer, attaches a clone of the microphone track and returns the complete local answer SDP. */
  async start(offerSdp: string, iceServers: RTCIceServer[], micTrack: MediaStreamTrack): Promise<string> {
    const pc = this.openPeer(iceServers);
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      this.track = micTrack.clone();
      this.applyTrack();
      this.sender = pc.addTrack(this.track);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.gathered(pc);
      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error('no local description');
      return sdp;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** v2.0-c: attaches a clone of the microphone track and returns the complete local offer SDP. */
  async startOutbound(iceServers: RTCIceServer[], micTrack: MediaStreamTrack): Promise<string> {
    const pc = this.openPeer(iceServers);
    try {
      this.track = micTrack.clone();
      this.applyTrack();
      this.sender = pc.addTrack(this.track);
      await pc.setLocalDescription(await pc.createOffer());
      await this.gathered(pc);
      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error('no local description');
      return sdp;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** v2.0-c: Meta's answer to our offer. */
  async applyAnswer(answerSdp: string): Promise<void> {
    try {
      if (!this.pc || this.closed) throw new Error('session closed');
      await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private gathered(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      };
      const check = () => { if (pc.iceGatheringState === 'complete') done(); };
      const timer = setTimeout(done, this.options.gatherTimeoutMs ?? GATHER_TIMEOUT_MS);
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  private applyTrack(): void {
    if (this.track) this.track.enabled = !this._muted && !this._held;
  }

  setMuted(muted: boolean): void {
    this._muted = muted;
    this.applyTrack();
  }

  setHeld(held: boolean): void {
    this._held = held;
    this.applyTrack();
    if (this.audio) this.audio.muted = held;
  }

  /** Both sides of the call for the recorder (v2.0-e): our microphone clone (silent while muted or held) and the customer. */
  recordingSources(): { local: MediaStreamTrack | null; remote: MediaStream | null } {
    return { local: this.track, remote: this.remoteStream };
  }

  /** v2.0-h: what the other side hears; null goes back to our microphone (muted or held as before). */
  async setOutgoingTrack(track: MediaStreamTrack | null): Promise<void> {
    await this.sender?.replaceTrack(track ?? this.track);
  }

  onState(listener: (state: PeerState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get state(): PeerState | 'new' {
    return this.pc?.connectionState ?? 'new';
  }

  async sampleQuality(): Promise<QualitySample | null> {
    if (!this.pc || this.closed) return null;
    try {
      return readQualitySample(await this.pc.getStats(), this.pc.iceConnectionState);
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.track?.stop();
    this.remoteStream = null;
    this.sender = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
    }
    try {
      this.pc?.close();
    } catch {
      // already closed
    }
  }
}

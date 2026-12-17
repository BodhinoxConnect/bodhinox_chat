/**
 * The connection between two teammates' browsers on a live call (v2.0-h). It is a CallSession (same no-trickle hand-shake,
 * gathering cap, track clone and audio element), named for what the two sides do: the guest offers, the host answers.
 * No network requests in this file.
 */
import { CallSession, type AudioSink, type CallSessionOptions, type PeerState } from './call-session';

export class BridgePeer {
  private readonly session: CallSession;
  private sink: AudioSink | null = null;

  constructor(options: CallSessionOptions) {
    const { createAudio } = options;
    this.session = new CallSession({ ...options, createAudio: createAudio && (() => (this.sink = createAudio())) });
  }

  /** Guest: the complete offer. Listen only until setListenOnly(false), so nothing is said before the guest chooses to. */
  offer(iceServers: RTCIceServer[], mic: MediaStreamTrack): Promise<string> {
    this.session.setMuted(true);
    return this.session.startOutbound(iceServers, mic);
  }

  /** Host: the complete answer, sending the mix made for the guest. */
  answer(offerSdp: string, iceServers: RTCIceServer[], mix: MediaStreamTrack): Promise<string> {
    return this.session.start(offerSdp, iceServers, mix);
  }

  applyAnswer(answerSdp: string): Promise<void> {
    return this.session.applyAnswer(answerSdp);
  }

  setListenOnly(listenOnly: boolean): void {
    this.session.setMuted(listenOnly);
  }

  /** Do not play the other teammate here; what they hear does not change. */
  setSilent(silent: boolean): void {
    if (this.sink) this.sink.muted = silent;
  }

  /** The other teammate's sound, once their description has been applied. */
  get remote(): MediaStream | null {
    return this.session.recordingSources().remote;
  }

  onState(listener: (state: PeerState) => void): () => void {
    return this.session.onState(listener);
  }

  close(): void {
    this.session.close();
  }
}

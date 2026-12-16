import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallSession, GATHER_TIMEOUT_MS, type AudioSink } from './call-session';

class FakeTrack {
  enabled = true;
  stopped = false;
  clones: FakeTrack[] = [];
  clone() { const c = new FakeTrack(); this.clones.push(c); return c; }
  stop() { this.stopped = true; }
}

function fakePeer(opts: { gathering?: 'complete' | 'gathering'; failRemote?: boolean } = {}) {
  const calls: string[] = [];
  const listeners: Record<string, (() => void)[]> = {};
  const pc = {
    calls, closed: false, iceGatheringState: opts.gathering ?? 'complete', connectionState: 'new', iceConnectionState: 'new',
    localDescription: null as null | { sdp: string },
    ontrack: null, onconnectionstatechange: null as null | (() => void),
    setRemoteDescription: vi.fn(async (d: { type: string; sdp: string }) => {
      calls.push(`remote:${d.type}`);
      if (opts.failRemote) throw new Error('bad offer');
    }),
    addTrack: vi.fn((track: unknown) => { calls.push('addTrack'); return track; }),
    createOffer: vi.fn(async () => { calls.push('createOffer'); return { type: 'offer', sdp: 'v=0 draft' }; }),
    createAnswer: vi.fn(async () => { calls.push('createAnswer'); return { type: 'answer', sdp: 'v=0 draft' }; }),
    setLocalDescription: vi.fn(async () => { calls.push('setLocal'); pc.localDescription = { sdp: 'v=0 gathered' }; }),
    addEventListener: (name: string, fn: () => void) => { (listeners[name] ??= []).push(fn); },
    removeEventListener: (name: string, fn: () => void) => { listeners[name] = (listeners[name] ?? []).filter((f) => f !== fn); },
    fire: (name: string) => { for (const fn of listeners[name] ?? []) fn(); },
    getStats: vi.fn(async () => ({ forEach: () => {} })),
    close: vi.fn(() => { pc.closed = true; }),
  };
  return pc;
}
const audio = (): AudioSink & { paused: boolean } => ({ srcObject: null, muted: false, autoplay: false, paused: false, play: () => {}, pause() { this.paused = true; } });

afterEach(() => { vi.useRealTimers(); });

describe('CallSession', () => {
  it('applies the offer, adds a cloned mic track, answers and returns the gathered SDP, in that order', async () => {
    const pc = fakePeer();
    const mic = new FakeTrack();
    const session = new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection });
    expect(await session.start('v=0 offer', [], mic as unknown as MediaStreamTrack)).toBe('v=0 gathered');
    expect(pc.calls).toEqual(['remote:offer', 'addTrack', 'createAnswer', 'setLocal']);
    expect(pc.addTrack.mock.calls[0][0]).toBe(mic.clones[0]);
  });

  it('waits for ICE gathering to complete, or for the cap', async () => {
    vi.useFakeTimers();
    const pc = fakePeer({ gathering: 'gathering' });
    const session = new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection });
    let done = false;
    const promise = session.start('v=0', [], new FakeTrack() as unknown as MediaStreamTrack).then((sdp) => { done = true; return sdp; });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    pc.iceGatheringState = 'complete';
    pc.fire('icegatheringstatechange');
    expect(await promise).toBe('v=0 gathered');

    const slow = fakePeer({ gathering: 'gathering' });
    const capped = new CallSession({ createPeer: () => slow as unknown as RTCPeerConnection });
    let finished = false;
    const second = capped.start('v=0', [], new FakeTrack() as unknown as MediaStreamTrack).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(GATHER_TIMEOUT_MS - 10);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    await second;
    expect(finished).toBe(true);
  });

  it('mutes and holds through the cloned track; resume restores the earlier mute', async () => {
    const sink = audio();
    const mic = new FakeTrack();
    const session = new CallSession({ createPeer: () => fakePeer() as unknown as RTCPeerConnection, createAudio: () => sink });
    await session.start('v=0', [], mic as unknown as MediaStreamTrack);
    const track = mic.clones[0];
    session.setMuted(true);
    expect(track.enabled).toBe(false);
    session.setMuted(false);
    expect(track.enabled).toBe(true);
    session.setMuted(true);
    session.setHeld(true);
    expect([track.enabled, sink.muted]).toEqual([false, true]);
    session.setHeld(false);
    expect([track.enabled, sink.muted, session.muted]).toEqual([false, false, true]);
    session.setMuted(false);
    expect(track.enabled).toBe(true);
    expect(mic.enabled).toBe(true);
  });

  it('close stops the cloned track and closes the peer', async () => {
    const pc = fakePeer();
    const mic = new FakeTrack();
    const sink = audio();
    const session = new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection, createAudio: () => sink });
    await session.start('v=0', [], mic as unknown as MediaStreamTrack);
    session.close();
    expect(mic.clones[0].stopped).toBe(true);
    expect(mic.stopped).toBe(false);
    expect(pc.closed).toBe(true);
    expect(sink.paused).toBe(true);
  });

  it('rejects and closes when the offer cannot be applied', async () => {
    const pc = fakePeer({ failRemote: true });
    const session = new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection });
    await expect(session.start('v=0', [], new FakeTrack() as unknown as MediaStreamTrack)).rejects.toThrow('bad offer');
    expect(pc.closed).toBe(true);
    expect(pc.addTrack).not.toHaveBeenCalled();
  });
});

describe('CallSession for a call we place (v2.0-c)', () => {
  const make = (opts = {}) => {
    const pc = fakePeer(opts);
    return { pc, session: new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection }) };
  };
  it('returns the gathered offer, then applies the answer', async () => {
    const { pc, session } = make();
    const mic = new FakeTrack();
    expect(await session.startOutbound([], mic as unknown as MediaStreamTrack)).toBe('v=0 gathered');
    expect(pc.calls).toEqual(['addTrack', 'createOffer', 'setLocal']);
    expect(pc.addTrack.mock.calls[0][0]).toBe(mic.clones[0]);
    await session.applyAnswer('v=0 meta');
    expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'v=0 meta' });
  });

  it('gives the recorder both sides of a call in either direction (v2.0-e)', async () => {
    const remote = { id: 'customer' } as unknown as MediaStream;
    for (const start of ['start', 'startOutbound'] as const) {
      const { pc, session } = make();
      const mic = new FakeTrack();
      if (start === 'start') await session.start('v=0', [], mic as unknown as MediaStreamTrack);
      else await session.startOutbound([], mic as unknown as MediaStreamTrack);
      expect(session.recordingSources()).toEqual({ local: mic.clones[0], remote: null });
      (pc.ontrack as unknown as (event: unknown) => void)({ streams: [remote], track: {} });
      expect(session.recordingSources().remote).toBe(remote);
      session.close();
      expect(session.recordingSources().remote).toBeNull();
    }
  });

  it('closes the peer when the offer or the answer fails', async () => {
    const first = make();
    first.pc.createOffer.mockRejectedValueOnce(new Error('no'));
    await expect(first.session.startOutbound([], new FakeTrack() as unknown as MediaStreamTrack)).rejects.toThrow('no');
    expect(first.pc.closed).toBe(true);
    const second = make({ failRemote: true });
    await second.session.startOutbound([], new FakeTrack() as unknown as MediaStreamTrack);
    await expect(second.session.applyAnswer('bad')).rejects.toThrow('bad offer');
    expect(second.pc.closed).toBe(true);
  });
});

describe('setOutgoingTrack (v2.0-h)', () => {
  it('sends the given track in either direction, and null goes back to the microphone clone', async () => {
    for (const start of ['start', 'startOutbound'] as const) {
      const pc = fakePeer();
      const replaceTrack = vi.fn(async () => undefined);
      pc.addTrack.mockReturnValueOnce({ replaceTrack });
      const session = new CallSession({ createPeer: () => pc as unknown as RTCPeerConnection });
      const mic = new FakeTrack();
      if (start === 'start') await session.start('v=0', [], mic as unknown as MediaStreamTrack);
      else await session.startOutbound([], mic as unknown as MediaStreamTrack);
      const mix = new FakeTrack() as unknown as MediaStreamTrack;
      await session.setOutgoingTrack(mix);
      await session.setOutgoingTrack(null);
      expect(replaceTrack.mock.calls).toEqual([[mix], [mic.clones[0]]]);
      session.close();
      await session.setOutgoingTrack(mix);
      expect(replaceTrack).toHaveBeenCalledTimes(2);
    }
  });
});

// v2.0-h the browser side of joining a live call, with the server, the peers and the mixer faked.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeMixer } from './audio-mixer';
import { BridgeController, type BridgeDeps, type BridgeSnapshot, type PeerLike } from './bridge-controller';
import { BridgePeer } from './bridge-peer';
import type { BridgeInfo, BridgeInviteInfo, CallInfo, SessionView } from './call-controller';

const CALL = 'call-1', BRIDGE = 'bridge-1';
const call: CallInfo = { id: CALL, started_at: '2027-01-01T00:00:00Z', conversation_id: null, contact: null, number: { id: 'n', label: 'Sales' } };
const invite: BridgeInviteInfo = { bridge_id: BRIDGE, expires_at: '2027-01-01T00:01:00Z', from: { name: 'Asha' }, call };
const ravi = { id: 'ravi', name: 'Ravi' };
const bridge = (role: 'host' | 'guest', extra: Partial<BridgeInfo> = {}): BridgeInfo => ({
  bridge_id: BRIDGE, call_id: CALL, role, status: 'live', handed_over: false, peer: ravi, ...extra,
});
const snap = (sessions: string[], bridges: BridgeInfo[] = []): BridgeSnapshot => ({ sessions: sessions.map((id) => ({ id }) as SessionView), bridges });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

type Reply = { status: number; body?: unknown };
let log: string[];
let notices: string[];
let replies: Record<string, Reply | Reply[]>;
let state: ((state: RTCPeerConnectionState) => void) | null;
let peer: { [K in keyof PeerLike]: PeerLike[K] };
let outgoing: ReturnType<typeof vi.fn>;
let mixer: { [K in keyof BridgeMixer]: BridgeMixer[K] };
let micTrack: { enabled: boolean; stop: ReturnType<typeof vi.fn> };
let muted: boolean;
let deps: BridgeDeps;
let c: BridgeController;

beforeEach(() => {
  log = []; notices = []; state = null;
  replies = {
    [`POST ${CALL}/bridge`]: { status: 201, body: { bridge_id: BRIDGE, expires_at: invite.expires_at } },
    [`POST bridges/${BRIDGE}/ice`]: { status: 200, body: { ice_servers: [{ urls: ['turn:t'], username: 'u', credential: 'c' }] } },
  };
  peer = {
    offer: vi.fn(async () => 'guest offer'), answer: vi.fn(async () => 'host answer'), applyAnswer: vi.fn(async () => undefined),
    setListenOnly: vi.fn(), setSilent: vi.fn(), remote: 'other voice' as unknown as MediaStream, onState: (fn) => { state = fn; return () => {}; }, close: vi.fn(),
  };
  mixer = {
    toCustomerTrack: 'to customer' as unknown as MediaStreamTrack, toGuestTrack: 'to guest' as unknown as MediaStreamTrack,
    setGuest: vi.fn(), setHandedOver: vi.fn(), close: vi.fn(),
  };
  outgoing = vi.fn(async () => undefined);
  muted = false;
  micTrack = { enabled: true, stop: vi.fn() };
  deps = {
    fetch: async (url, init) => {
      const key = `${init?.method ?? 'GET'} ${url.replace('/api/calls/', '')}`;
      log.push(init?.keepalive ? `${key} keepalive` : key);
      const reply = replies[key];
      const { status, body } = (Array.isArray(reply) ? (reply.length > 1 ? reply.shift() : reply[0]) : reply) ?? { status: 200, body: {} };
      return new Response(JSON.stringify(body ?? {}), { status });
    },
    getMic: vi.fn(async () => ({ getAudioTracks: () => [micTrack], getTracks: () => [micTrack] }) as unknown as MediaStream),
    createPeer: () => peer as PeerLike,
    createMixer: vi.fn(async () => mixer as BridgeMixer),
    sessionFor: (id) => (id === CALL ? { recordingSources: () => ({ local: 'mic', remote: 'customer' }), setOutgoingTrack: outgoing } as never : undefined),
    setMuted: vi.fn((_id, next) => { const before = muted; muted = next; return before; }),
    recordGuest: vi.fn(), notify: (key) => { notices.push(key); }, sleep: async () => undefined, now: () => 0,
  };
  c = new BridgeController(deps);
});
const count = (key: string) => log.filter((line) => line === key).length;

async function hosted() {
  replies[`GET bridges/${BRIDGE}/session`] = [{ status: 200, body: { status: 'invited' } }, { status: 200, body: { status: 'joining', sdp_offer: 'guest offer' } }];
  c.sync(snap([CALL]));
  await c.invite(CALL, ravi);
  state!('connected');
  await settle();
}
async function joined() {
  replies[`GET bridges/${BRIDGE}/session`] = [{ status: 200, body: { status: 'joining' } }, { status: 200, body: { status: 'answered', sdp_answer: 'host answer' } }];
  await c.join(invite);
  state!('connected');
}

describe('host', () => {
  it('answers the offer once with the guest mix, then sends the customer the mix of both', async () => {
    await hosted();
    expect(peer.answer).toHaveBeenCalledExactlyOnceWith('guest offer', [{ urls: ['turn:t'], username: 'u', credential: 'c' }], 'to guest');
    expect(count(`POST bridges/${BRIDGE}/answer`)).toBe(1);
    expect(mixer.setGuest).toHaveBeenCalledWith('other voice');
    expect(outgoing).toHaveBeenCalledExactlyOnceWith('to customer');
    expect(deps.recordGuest).toHaveBeenCalledWith(CALL, 'other voice');
    expect(c.getView().hosting[CALL]).toMatchObject({ status: 'joined', peer: ravi, handedOver: false });
    state!('disconnected');
    state!('connected');
    await settle();
    expect(outgoing).toHaveBeenCalledTimes(1);
  });

  it('a refused or unclear answer is never posted again: the bridge closes and the call goes on', async () => {
    replies[`POST bridges/${BRIDGE}/answer`] = { status: 500 };
    replies[`GET bridges/${BRIDGE}/session`] = { status: 200, body: { status: 'joining', sdp_offer: 'x' } };
    c.sync(snap([CALL]));
    await c.invite(CALL, ravi);
    await settle();
    expect(count(`POST bridges/${BRIDGE}/answer`)).toBe(1);
    expect(count(`POST bridges/${BRIDGE}/leave`)).toBe(1);
    expect(notices).toEqual(['bridge.failed']);
    expect(outgoing).toHaveBeenCalledWith(null);
    expect(mixer.close).toHaveBeenCalled();
  });

  it('keeps the microphone when the browser holds the sound back', async () => {
    vi.mocked(deps.createMixer).mockRejectedValueOnce(new Error('audio context not running'));
    replies[`GET bridges/${BRIDGE}/session`] = { status: 200, body: { status: 'joining', sdp_offer: 'x' } };
    await c.invite(CALL, ravi);
    expect(outgoing).not.toHaveBeenCalledWith('to customer');
    expect(notices).toEqual(['bridge.failed']);
  });

  it('says why an invite did not work out', async () => {
    for (const [reply, notice] of [[{ status: 409, body: { code: 'target_unavailable' } }, 'transfer.targetUnavailable'],
      [{ status: 409, body: { code: 'bridge_exists' } }, 'bridge.busy'], [{ status: 500 }, 'bridge.failed']] as [Reply, string][]) {
      replies[`POST ${CALL}/bridge`] = reply;
      await c.invite(CALL, ravi);
      expect(notices.pop()).toBe(notice);
    }
    replies[`POST ${CALL}/bridge`] = { status: 201, body: { bridge_id: BRIDGE } };
    for (const status of ['declined', 'expired']) {
      replies[`GET bridges/${BRIDGE}/session`] = { status: 200, body: { status } };
      await c.invite(CALL, ravi);
      expect(notices.pop()).toBe(`bridge.${status}`);
    }
    expect(c.getView().hosting).toEqual({});
  });

  it('hand-over silences our microphone; when the teammate goes we are back on the call', async () => {
    await hosted();
    await c.handOver(CALL);
    expect(mixer.setHandedOver).toHaveBeenCalledExactlyOnceWith(true);
    c.sync(snap([CALL], [bridge('host', { handed_over: true })]));
    expect(c.getView().hosting[CALL].handedOver).toBe(true);
    c.sync(snap([CALL], []));
    await settle();
    expect(outgoing).toHaveBeenLastCalledWith(null);
    expect([vi.mocked(mixer.close).mock.calls.length, vi.mocked(peer.close).mock.calls.length]).toEqual([1, 1]);
    expect(notices).toEqual(['bridge.teammateLeft']);
    expect(count(`POST bridges/${BRIDGE}/leave`)).toBe(0);
  });

  it.each([false, true])('hand-over mutes the call itself, for its recording, and its end gives back the state before (muted: %s)', async (before) => {
    await hosted();
    muted = before;
    await c.handOver(CALL);
    c.sync(snap([CALL], [bridge('host', { handed_over: true })]));
    expect(muted).toBe(true);
    c.sync(snap([CALL], []));
    expect(muted).toBe(before);
    expect(deps.setMuted).toHaveBeenCalledTimes(2);
  });

  it('a bridge that ends without a hand-over leaves mute alone', async () => {
    await hosted();
    c.remove(CALL);
    expect(deps.setMuted).not.toHaveBeenCalled();
  });

  it('the call on hold for another one keeps its teammate, who is not played here meanwhile', async () => {
    await hosted();
    c.sync({ sessions: [{ id: CALL, held: true }, { id: 'other', held: false }] as SessionView[], bridges: [bridge('host')] });
    expect(peer.setSilent).toHaveBeenLastCalledWith(true);
    expect(c.getView().hosting[CALL].status).toBe('joined');
    c.sync(snap([CALL], [bridge('host')]));
    expect(peer.setSilent).toHaveBeenLastCalledWith(false);
  });

  it('an unclear hand-over is settled by the next poll', async () => {
    await hosted();
    replies[`POST ${CALL}/bridge/handover`] = { status: 500 };
    await c.handOver(CALL);
    expect(mixer.setHandedOver).not.toHaveBeenCalled();
    c.sync(snap([CALL], [bridge('host', { handed_over: true })]));
    expect(mixer.setHandedOver).toHaveBeenCalledWith(true);
  });

  it('closes when the call is over here, the connection fails, or the teammate is removed', async () => {
    await hosted();
    c.sync(snap([], []));
    expect(peer.close).toHaveBeenCalledTimes(1);
    await hosted();
    state!('failed');
    expect(notices).toEqual(['bridge.teammateLeft']);
    await hosted();
    c.remove(CALL);
    expect(count(`POST bridges/${BRIDGE}/leave`)).toBe(3);
    expect(c.getView().hosting).toEqual({});
  });

  it('a bridge the server has not listed yet is not taken for gone', async () => {
    await hosted();
    c.sync(snap([CALL], []));
    expect(c.getView().hosting[CALL].status).toBe('joined');
  });
});

describe('guest', () => {
  it('joins listening only, applies the answer once and reports live', async () => {
    await joined();
    expect(log.slice(0, 2)).toEqual([`POST bridges/${BRIDGE}/ice`, `POST bridges/${BRIDGE}/join`]);
    expect(peer.applyAnswer).toHaveBeenCalledExactlyOnceWith('host answer');
    expect(count(`POST bridges/${BRIDGE}/live`)).toBe(1);
    expect(c.getView().guest).toMatchObject({ bridgeId: BRIDGE, listenOnly: true, owner: false, joinedAt: 0 });
    expect(c.getView().handled).toEqual([BRIDGE]);
    c.toggleListenOnly();
    expect(peer.setListenOnly).toHaveBeenLastCalledWith(false);
    expect(c.getView().guest?.listenOnly).toBe(false);
  });

  it('a refused microphone shows a message and posts nothing', async () => {
    vi.mocked(deps.getMic).mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await c.join(invite);
    expect(c.getView()).toMatchObject({ guest: null, joining: null, error: { bridgeId: BRIDGE, key: 'micDenied' }, handled: [] });
    expect(log).toEqual([]);
  });

  it('cannot join beside a call of their own, and answering one leaves the bridge', async () => {
    c.sync(snap(['other']));
    await c.join(invite);
    expect([notices, log]).toEqual([['bridge.busy'], []]);
    c.sync(snap([]));
    await joined();
    c.sync(snap(['other'], [bridge('guest')]));
    expect(c.getView().guest).toBeNull();
    expect(count(`POST bridges/${BRIDGE}/leave`)).toBe(1);
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('a hand-over seen on the poll turns the microphone on, once', async () => {
    await joined();
    c.sync(snap([], [bridge('guest', { handed_over: true })]));
    c.sync(snap([], [bridge('guest', { handed_over: true })]));
    expect(peer.setListenOnly).toHaveBeenCalledExactlyOnceWith(false);
    expect(notices).toEqual(['bridge.youLead']);
    expect(c.getView().guest).toMatchObject({ owner: true, listenOnly: false });
  });

  it('only the owner ends the call; an unclear result keeps End available and is not re-sent', async () => {
    await joined();
    await c.endCall();
    expect(count(`POST bridges/${BRIDGE}/hangup`)).toBe(0);
    c.sync(snap([], [bridge('guest', { handed_over: true })]));
    replies[`POST bridges/${BRIDGE}/hangup`] = { status: 202, body: { status: 'uncertain' } };
    await c.endCall();
    expect(count(`POST bridges/${BRIDGE}/hangup`)).toBe(1);
    expect(notices).toEqual(['bridge.youLead', 'hangupUncertain']);
    expect(c.getView().guest?.ending).toBe(false);
    replies[`POST bridges/${BRIDGE}/hangup`] = { status: 200, body: { status: 'ending' } };
    await c.endCall();
    expect(c.getView().guest).toBeNull();
  });

  it('an expired invite, a removal, a decline and a closing tab', async () => {
    replies[`POST bridges/${BRIDGE}/join`] = { status: 409, body: { code: 'bridge_expired' } };
    await c.join(invite);
    expect([notices, c.getView().guest]).toEqual([['bridge.expired'], null]);
    delete replies[`POST bridges/${BRIDGE}/join`];
    await joined();
    c.pagehide();
    expect(log.at(-1)).toBe(`POST bridges/${BRIDGE}/leave keepalive`);
    c.sync(snap([], [bridge('guest')]));
    c.sync(snap([], []));
    expect(notices).toEqual(['bridge.expired', 'bridge.ended']);
    await c.decline({ ...invite, bridge_id: 'other' });
    expect(c.getView().handled).toContain('other');
    expect(log.at(-1)).toBe('POST bridges/other/leave');
  });
});

describe('BridgePeer', () => {
  it('offers with a silent clone of the microphone until listen only is turned off', async () => {
    const clone = { enabled: true, stop: vi.fn() };
    const pc = {
      iceGatheringState: 'complete', localDescription: { sdp: 'v=0 offer' }, addTrack: vi.fn(), createOffer: async () => ({}), setLocalDescription: async () => undefined, close: vi.fn(),
    };
    const real = new BridgePeer({ createPeer: () => pc as unknown as RTCPeerConnection });
    expect(await real.offer([], { clone: () => clone } as unknown as MediaStreamTrack)).toBe('v=0 offer');
    expect([pc.addTrack.mock.calls[0][0], clone.enabled]).toEqual([clone, false]);
    real.setListenOnly(false);
    expect(clone.enabled).toBe(true);
    real.close();
    expect([clone.stop.mock.calls.length, pc.close.mock.calls.length]).toEqual([1, 1]);
  });
});

'use client';

// v2.0-h: joining a live call and handing it over (src/lib/calls/bridge-controller.ts does the work; this wires in the
// browser). Null, with nothing created, unless NEXT_PUBLIC_WHATSAPP_CALL_BRIDGE_ENABLED is "true" and the server says the
// bridge is on.
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { authFetch } from '@/lib/auth/client';
import { createBridgeMixer } from '@/lib/calls/audio-mixer';
import { BridgeController, EMPTY_BRIDGE, type BridgeNotice, type BridgeView, type Teammate } from '@/lib/calls/bridge-controller';
import { BridgePeer } from '@/lib/calls/bridge-peer';
import { callBridgePublicEnabled } from '@/lib/calls/bridge-public-flag';
import type { BridgeInviteInfo, CallController, CallsSnapshot } from '@/lib/calls/call-controller';
import { openAudioContext, recordingStore } from '@/lib/calls/recorder';

export interface BridgeApi {
  view: BridgeView;
  invite: (callId: string, peer: Teammate) => void;
  handOver: (callId: string) => void;
  remove: (callId: string) => void;
  join: (invite: BridgeInviteInfo) => void;
  decline: (invite: BridgeInviteInfo) => void;
  toggleListenOnly: () => void;
  leave: () => void;
  endCall: () => void;
}

/** For the call bar's active row; null while the bridge is off. */
export const BridgeContext = createContext<BridgeApi | null>(null);
export const useBridge = () => useContext(BridgeContext);

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const noopSubscribe = () => () => {};
const empty = () => EMPTY_BRIDGE;

function browserBridge(controller: CallController, notify: (key: BridgeNotice) => void): BridgeController {
  return new BridgeController({
    fetch: (url, init) => authFetch(url, init),
    getMic: () => navigator.mediaDevices.getUserMedia({ audio: true }),
    createPeer: () => new BridgePeer({ createPeer: (config) => new RTCPeerConnection(config), createAudio: () => new Audio() }),
    createMixer: async (mic, customer) => {
      const context = await openAudioContext({ createContext: () => new AudioContext() }, sleep);
      try {
        return createBridgeMixer({ context, createStream: (track) => new MediaStream([track]), mic, customer });
      } catch (error) {
        void context.close().catch(() => undefined);
        throw error;
      }
    },
    sessionFor: (callId) => controller.sessionFor(callId),
    setMuted: (callId, muted) => controller.setMuted(callId, muted),
    recordGuest: (callId, stream) => recordingStore.addSource(callId, stream),
    notify,
    sleep,
  });
}

export function useCallBridge(controller: CallController | null, snapshot: CallsSnapshot, notify: (key: BridgeNotice) => void): BridgeApi | null {
  const on = callBridgePublicEnabled() && snapshot.bridgeEnabled && snapshot.webrtcSupported;
  const [bridge, setBridge] = useState<BridgeController | null>(null);

  useEffect(() => {
    if (!controller || !on) return;
    const instance = browserBridge(controller, notify);
    setBridge(instance);
    const onPagehide = () => instance.pagehide();
    window.addEventListener('pagehide', onPagehide);
    return () => {
      window.removeEventListener('pagehide', onPagehide);
      instance.stop();
      setBridge(null);
    };
    // One bridge controller per call controller; notify only formats notices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, on]);

  useEffect(() => { bridge?.sync(snapshot); }, [bridge, snapshot]);

  const view = useSyncExternalStore(bridge?.subscribe ?? noopSubscribe, bridge?.getView ?? empty, empty);
  return useMemo(() => (bridge ? {
    view,
    invite: (callId, peer) => { void bridge.invite(callId, peer); },
    handOver: (callId) => { void bridge.handOver(callId); },
    remove: (callId) => bridge.remove(callId),
    join: (invite) => { void bridge.join(invite); },
    decline: (invite) => { void bridge.decline(invite); },
    toggleListenOnly: () => bridge.toggleListenOnly(),
    leave: () => bridge.leave(),
    endCall: () => { void bridge.endCall(); },
  } : null), [bridge, view]);
}

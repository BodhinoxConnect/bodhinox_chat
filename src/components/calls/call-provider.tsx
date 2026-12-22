'use client';

// v2.0-b answer WhatsApp calls anywhere in the dashboard. With NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED unset this
// returns its children untouched: no request, no element, no listener. Otherwise it runs a CallController
// (src/lib/calls/call-controller.ts) and renders the incoming-call banner and the call bar beside the page.
// v2.0-c/h hook into useCalls(). v2.0-h adds sending a ringing call to a teammate, the admins' list of calls ringing for
// others, and, behind its own switch, a teammate joining a live call (use-call-bridge.ts).
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { authFetch } from '@/lib/auth/client';
import { CallController, type CallInfo, type CallsSnapshot, type ChannelLike, type ControllerDeps, type NoticeKey } from '@/lib/calls/call-controller';
import { CallSession } from '@/lib/calls/call-session';
import { createWorkerTimers, type WorkerLike } from '@/lib/calls/worker-timers';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { MAX_SESSIONS } from '@/lib/calls/limits';
import { BridgeBar } from './bridge-bar';
import { BridgeInviteBanner } from './bridge-invite-banner';
import { CallBar } from './call-bar';
import { CallWatchList } from './call-watch-list';
import { IncomingCallBanner } from './incoming-call-banner';
import { BridgeContext, useCallBridge } from './use-call-bridge';
import { useCallRecording } from './use-call-recording';

export interface CallsApi {
  ringing: CallsSnapshot['ringing'];
  sessions: CallsSnapshot['sessions'];
  answer: (id: string) => void;
  decline: (id: string) => void;
  silence: (id: string) => void;
  end: (id: string) => void;
  toggleMute: (id: string) => void;
  toggleHold: (id: string) => void;
  /** v2.0-c: call the customer of a chat; resolves once the call was placed, refused or is over before it connected. */
  call: (conversationId: string, info: Pick<CallInfo, 'contact' | 'number'>, iceServers: RTCIceServer[]) => Promise<void>;
  /** v2.0-h: ring these teammates instead; take over a call that rings for someone else (owner, admin). */
  sendTo: (id: string, userIds: string[]) => void;
  takeOver: (id: string) => void;
}

const CallsContext = createContext<CallsApi | null>(null);

/** The call state and actions, or null when calling is off in this build. */
export function useCalls(): CallsApi | null {
  return useContext(CallsContext);
}

const EMPTY: CallsSnapshot = {
  enabled: false, webrtcSupported: false, ringing: [], sessions: [], lost: [], busy: [], bannerError: null, ending: [],
  watching: [], bridgeEnabled: false, invites: [], bridges: [],
};
const noopSubscribe = () => () => {};

export function browserCallDeps(notify: (key: NoticeKey) => void): ControllerDeps {
  const webrtcSupported = typeof RTCPeerConnection !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  return {
    fetch: (url, init) => authFetch(url, init),
    getMic: () => {
      if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(Object.assign(new Error('no microphone'), { name: 'NotFoundError' }));
      return navigator.mediaDevices.getUserMedia({ audio: true });
    },
    createSession: () => new CallSession({ createPeer: (config) => new RTCPeerConnection(config), createAudio: () => new Audio() }),
    // Only onmessage, postMessage and close are used; the DOM event type is wider than ChannelLike's.
    channel: typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('bodhinox-calls') as unknown as ChannelLike : null,
    storage: (() => { try { return window.sessionStorage; } catch { return null; } })(),
    notify,
    webrtcSupported,
    ...createWorkerTimers(() => new Worker('/call-timer-worker.js') as unknown as WorkerLike),
  };
}

function CallProviderOn({ children, createDeps }: { children: React.ReactNode; createDeps: (notify: (key: NoticeKey) => void) => ControllerDeps }) {
  const t = useTranslations('Calls');
  const [controller, setController] = useState<CallController | null>(null);

  useEffect(() => {
    const instance = new CallController(createDeps((key) => toast(t(key))));
    setController(instance);
    instance.start();
    const onPagehide = () => instance.pagehide();
    const onVisible = () => { if (document.visibilityState === 'visible') instance.wake(); };
    window.addEventListener('pagehide', onPagehide);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('pagehide', onPagehide);
      document.removeEventListener('visibilitychange', onVisible);
      instance.stop();
    };
    // One controller per mount; t only formats notices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createDeps]);

  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getSnapshot ?? (() => EMPTY),
    () => EMPTY,
  );
  useCallRecording(controller, snapshot.sessions);
  const bridge = useCallBridge(controller, snapshot, (key) => toast(t(key)));

  const api = useMemo<CallsApi>(() => ({
    ringing: snapshot.ringing,
    sessions: snapshot.sessions,
    answer: (id) => { void controller?.answer(id); },
    decline: (id) => { void controller?.decline(id); },
    silence: (id) => controller?.silence(id),
    end: (id) => { void controller?.end(id); },
    toggleMute: (id) => controller?.toggleMute(id),
    toggleHold: (id) => controller?.toggleHold(id),
    call: async (conversationId, info, iceServers) => { await controller?.placeCall(conversationId, info, iceServers); },
    sendTo: (id, userIds) => { void controller?.redirect(id, userIds); },
    takeOver: (id) => { void controller?.takeOver(id); },
  }), [controller, snapshot]);

  return (
    <CallsContext.Provider value={api}>
      {children}
      {snapshot.enabled ? (
        <IncomingCallBanner
          calls={snapshot.ringing}
          liveCount={snapshot.sessions.length}
          busy={snapshot.busy}
          error={snapshot.bannerError}
          webrtcSupported={snapshot.webrtcSupported}
          onAnswer={api.answer}
          onDecline={api.decline}
          onSilence={api.silence}
          onSend={api.sendTo}
        />
      ) : null}
      <CallWatchList
        calls={snapshot.watching} error={snapshot.bannerError} canAnswer={snapshot.webrtcSupported && snapshot.sessions.length < MAX_SESSIONS} onTakeOver={api.takeOver}
      />
      <BridgeContext.Provider value={bridge}>
        <CallBar sessions={snapshot.sessions} lost={snapshot.lost} ending={snapshot.ending} onEnd={api.end} onMute={api.toggleMute} onHold={api.toggleHold} />
        <BridgeInviteBanner invites={snapshot.invites} below={snapshot.ringing.length > 0} />
        <BridgeBar bridges={snapshot.bridges} invites={snapshot.invites} />
      </BridgeContext.Provider>
    </CallsContext.Provider>
  );
}

export function CallProvider({ children, createDeps = browserCallDeps }: {
  children: React.ReactNode;
  createDeps?: (notify: (key: NoticeKey) => void) => ControllerDeps;
}) {
  if (!callingPublicEnabled()) return <>{children}</>;
  return <CallProviderOn createDeps={createDeps}>{children}</CallProviderOn>;
}

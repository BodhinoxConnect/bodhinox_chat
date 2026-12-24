'use client';

// v2.0-e: records the calls this tab holds (src/lib/calls/recorder.ts does the work; this wires in the browser).
// Nothing happens without NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED, or in a browser that cannot record.
import { useEffect, useRef } from 'react';

import { authFetch } from '@/lib/auth/client';
import type { CallController, SessionView } from '@/lib/calls/call-controller';
import { CallRecordings } from '@/lib/calls/recorder';
import { callRecordingPublicEnabled } from '@/lib/calls/recording-flag';

export function useCallRecording(controller: CallController | null, sessions: SessionView[]): void {
  const recordings = useRef<CallRecordings | null>(null);

  useEffect(() => {
    if (!controller || !callRecordingPublicEnabled() || typeof MediaRecorder === 'undefined' || typeof AudioContext === 'undefined') return;
    const instance = new CallRecordings({
      fetch: (url, init) => authFetch(url, init),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      sources: (id) => controller.sessionFor(id)?.recordingSources?.(),
      isTypeSupported: (type) => MediaRecorder.isTypeSupported(type),
      createContext: () => new AudioContext(),
      createRecorder: (stream, options) => new MediaRecorder(stream, options),
      createStream: (track) => new MediaStream([track]),
    });
    recordings.current = instance;
    return () => {
      recordings.current = null;
      instance.stop();
    };
  }, [controller]);

  useEffect(() => { recordings.current?.sync(sessions); }, [controller, sessions]);
}

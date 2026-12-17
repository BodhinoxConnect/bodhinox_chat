/**
 * Whether call transcripts (v2.0-e2) can be made on this deployment: call recording is on, AI is not switched off and a
 * speech-to-text provider is set. No switch of its own, and not VOICE_TRANSCRIPTS_ENABLED (voice notes only). Server only.
 * Each workspace also has its own switch (transcripts_enabled), off until an admin turns it on.
 */
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { transcribeConfigured } from '@/lib/ai/transcribe/runtime';
import { callRecordingEnabled } from './recording-flag';

export const callTranscriptsConfigured = (): boolean => callRecordingEnabled() && aiDeploymentEnabled() && transcribeConfigured();

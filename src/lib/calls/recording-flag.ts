/**
 * Call recording switch (v2.0-e). Off unless calling is on and WHATSAPP_CALL_RECORDING_ENABLED is exactly "true"
 * (web and worker). Off: every recording route answers 404 before the session is read and the call list carries
 * nothing new. The retention sweep and the finalize job do not read the switch, so recordings made while it was on
 * still settle and expire. Each workspace also has its own mode, off until an admin turns it on.
 */
import { callingEnabled, callingPublicEnabled } from '@/lib/whatsapp/calling/flag';

export function callRecordingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return callingEnabled(env) && env.WHATSAPP_CALL_RECORDING_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function callRecordingPublicEnabled(): boolean {
  return callingPublicEnabled() && process.env.NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED === 'true';
}

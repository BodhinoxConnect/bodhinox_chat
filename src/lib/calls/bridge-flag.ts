/**
 * Joining a live call and handing it over (v2.0-h). Off unless calling is on, WHATSAPP_CALL_BRIDGE_ENABLED is exactly
 * "true" (web only) and a TURN relay is configured (turn.ts). Off: every bridge route answers 404 before the session is
 * read, /api/calls/active runs no bridge query and nothing renders. Sending a ringing call to a teammate needs only the
 * calling switch. The browser mirror is in bridge-public-flag.ts: this file reaches node:crypto.
 */
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { turnConfigured } from './turn';

let warned = false;

export function callBridgeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (!callingEnabled(env) || env.WHATSAPP_CALL_BRIDGE_ENABLED !== 'true') return false;
  if (turnConfigured(env)) return true;
  if (!warned) console.warn('[calls] bridge needs TURN');
  warned = true;
  return false;
}

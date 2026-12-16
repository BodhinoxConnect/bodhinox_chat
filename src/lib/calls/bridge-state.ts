/**
 * The steps of joining a live call (v2.0-h, pure). The guarded UPDATEs in bridge.ts mirror this table.
 *
 * invited -> joining (guest, offer) -> answered (host, answer) -> live (guest) -> ended. A step not taken by expires_at
 * leaves the bridge expired; the call ending closes it from any open step (database trigger).
 */
export type BridgeStatus = 'invited' | 'joining' | 'answered' | 'live' | 'ended' | 'declined' | 'expired';
export type BridgeRole = 'host' | 'guest';
export type BridgeEvent = 'join' | 'answer' | 'live' | 'leave' | 'handover' | 'call_ended';

export const OPEN_BRIDGE: readonly BridgeStatus[] = ['invited', 'joining', 'answered', 'live'];

/** The status to act on: a step that ran out of time is over, whatever the row still says. */
export function effectiveBridgeStatus(row: { status: BridgeStatus; expires_at: Date }, now: Date): BridgeStatus {
  const waiting = row.status === 'invited' || row.status === 'joining' || row.status === 'answered';
  return waiting && row.expires_at <= now ? 'expired' : row.status;
}

/** The status after the event, or null when this role may not do that now. */
export function nextBridgeStatus(status: BridgeStatus, event: BridgeEvent, role: BridgeRole): BridgeStatus | null {
  if (!OPEN_BRIDGE.includes(status)) return null;
  switch (event) {
    case 'join': return role === 'guest' && status === 'invited' ? 'joining' : null;
    case 'answer': return role === 'host' && status === 'joining' ? 'answered' : null;
    case 'live': return role === 'guest' && status === 'answered' ? 'live' : null;
    case 'leave': return role === 'guest' && status === 'invited' ? 'declined' : 'ended';
    case 'handover': return role === 'host' && status === 'live' ? 'live' : null;
    case 'call_ended': return status === 'invited' ? 'expired' : 'ended';
  }
}

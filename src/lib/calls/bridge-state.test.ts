import { describe, expect, it } from 'vitest';
import { effectiveBridgeStatus, nextBridgeStatus, OPEN_BRIDGE, type BridgeEvent, type BridgeRole, type BridgeStatus } from './bridge-state';

const STATUSES: BridgeStatus[] = ['invited', 'joining', 'answered', 'live', 'ended', 'declined', 'expired'];
const EVENTS: BridgeEvent[] = ['join', 'answer', 'live', 'leave', 'handover', 'call_ended'];
const ALLOWED: Record<string, BridgeStatus> = {
  'guest invited join': 'joining', 'host joining answer': 'answered', 'guest answered live': 'live', 'host live handover': 'live',
  'guest invited leave': 'declined', 'host invited leave': 'ended',
  'host invited call_ended': 'expired', 'guest invited call_ended': 'expired',
};
for (const role of ['host', 'guest']) for (const status of ['joining', 'answered', 'live']) {
  ALLOWED[`${role} ${status} leave`] = 'ended';
  ALLOWED[`${role} ${status} call_ended`] = 'ended';
}

describe('bridge state', () => {
  it('allows exactly the listed steps; everything else is refused', () => {
    for (const role of ['host', 'guest'] as BridgeRole[]) for (const status of STATUSES) for (const event of EVENTS) {
      const key = `${role} ${status} ${event}`;
      expect(nextBridgeStatus(status, event, role), key).toBe(ALLOWED[key] ?? null);
    }
  });
  it('a step past its deadline is expired; a live or closed bridge has no deadline', () => {
    const now = new Date('2027-01-01T00:01:00Z');
    const at = (status: BridgeStatus, ms: number) => effectiveBridgeStatus({ status, expires_at: new Date(now.getTime() + ms) }, now);
    for (const status of STATUSES) {
      expect(at(status, 1)).toBe(status);
      expect(at(status, 0)).toBe(['invited', 'joining', 'answered'].includes(status) ? 'expired' : status);
    }
    expect(OPEN_BRIDGE).toEqual(['invited', 'joining', 'answered', 'live']);
  });
});

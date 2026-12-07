import { describe, expect, it } from 'vitest';
import { broadcastMessagePayload, broadcastOrigin } from './message-origin';

describe('broadcast message origin', () => {
  it('round-trips the stored payload', () => {
    expect(broadcastOrigin(broadcastMessagePayload('b-1', '  Diwali sale '))).toEqual({ id: 'b-1', name: 'Diwali sale' });
    expect(broadcastMessagePayload('b-1', null)).toEqual({ broadcast_id: 'b-1' });
    expect(broadcastOrigin({ broadcast_id: 'b-2' })).toEqual({ id: 'b-2', name: null });
  });

  it('is null for any other message payload', () => {
    for (const payload of [null, undefined, 'x', [], {}, { kind: 'buttons', body: 'Hi' }, { ig: { external_echo: true } }, { broadcast_id: 5 }])
      expect(broadcastOrigin(payload)).toBeNull();
  });
});

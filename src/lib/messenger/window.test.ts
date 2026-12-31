// Messenger's reply window (v2.3-f) at the exact second.
import { describe, expect, it } from 'vitest';
import { messengerHumanAgentEnabled } from './config';
import { messengerWindow, messengerWindowBanner } from './window';

const now = new Date('2026-12-27T12:00:00.000Z');
const HOUR = 3_600_000, DAY = 24 * HOUR, SECOND = 1000;
const ago = (ms: number) => new Date(now.getTime() - ms);
const at = (age: number, sender: 'staff' | 'automated' = 'staff', humanAgentEnabled = false) =>
  messengerWindow({ lastCustomerAt: ago(age), sender, humanAgentEnabled, now });

describe('messengerWindow', () => {
  it('is open until the last second of 24 hours and closed at 24 hours, for a person and for anything automatic', () => {
    for (const sender of ['staff', 'automated'] as const) {
      expect(at(DAY - SECOND, sender)).toEqual({ humanAgentTag: false, closesAt: new Date(now.getTime() + SECOND) });
      expect(at(DAY, sender)).toBeNull();
      expect(at(DAY + SECOND, sender)).toBeNull();
    }
  });

  it('with Human Agent a person has until the last second of 7 days, tagged only after the 24 hours', () => {
    expect(at(DAY - SECOND, 'staff', true)?.humanAgentTag).toBe(false);
    expect(at(DAY, 'staff', true)).toEqual({ humanAgentTag: true, closesAt: new Date(now.getTime() + 6 * DAY) });
    expect(at(7 * DAY - SECOND, 'staff', true)?.humanAgentTag).toBe(true);
    expect(at(7 * DAY, 'staff', true)).toBeNull();
  });

  it('never gives the tag to anything automatic', () => {
    expect(at(DAY - SECOND, 'automated', true)?.humanAgentTag).toBe(false);
    for (const age of [DAY, 3 * DAY, 7 * DAY - SECOND]) expect(at(age, 'automated', true)).toBeNull();
  });

  it('is closed when the customer never wrote, or wrote in the future', () => {
    expect(messengerWindow({ lastCustomerAt: null, sender: 'staff', humanAgentEnabled: true, now })).toBeNull();
    expect(at(-HOUR, 'staff', true)).toBeNull();
  });

  it('tells the composer what to show', () => {
    expect(messengerWindowBanner(ago(HOUR), false, now)).toEqual({ kind: 'open', closesAt: new Date(now.getTime() + 23 * HOUR) });
    expect(messengerWindowBanner(ago(2 * DAY), true, now)).toEqual({ kind: 'human_agent', closesAt: new Date(now.getTime() + 5 * DAY) });
    expect(messengerWindowBanner(ago(2 * DAY), false, now)).toEqual({ kind: 'closed' });
  });

  it('Human Agent needs both switches, exactly', () => {
    const on = { MESSENGER_ENABLED: 'true', MESSENGER_HUMAN_AGENT_ENABLED: 'true' };
    expect(messengerHumanAgentEnabled(on)).toBe(true);
    for (const over of [{ MESSENGER_ENABLED: '' }, { MESSENGER_HUMAN_AGENT_ENABLED: 'TRUE' }, { MESSENGER_HUMAN_AGENT_ENABLED: undefined }])
      expect(messengerHumanAgentEnabled({ ...on, ...over })).toBe(false);
  });
});

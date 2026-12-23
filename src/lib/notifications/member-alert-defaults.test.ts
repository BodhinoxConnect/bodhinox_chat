import { describe, expect, it } from 'vitest';
import { MemberAlertDefaultsError, parseMemberAlertDefaultsInput, storedMemberAlertDefaults } from './member-alert-defaults';

const visible = ['mention', 'sla_breach'];
const mention = { event: 'mention', in_app: true, email: false, push: true };
const full = { events: [mention], sound: true, sound_volume: 40 };

describe('parseMemberAlertDefaultsInput', () => {
  it('accepts a removal and a full object', () => {
    expect(parseMemberAlertDefaultsInput({ defaults: null }, visible)).toBeNull();
    expect(parseMemberAlertDefaultsInput({ defaults: full }, visible)).toEqual(full);
    expect(parseMemberAlertDefaultsInput({ defaults: { ...full, events: [] } }, visible)).toEqual({ ...full, events: [] });
  });

  it.each([
    null, {}, [], { defaults: full, extra: 1 }, { defaults: { ...full, extra: 1 } }, { defaults: { events: [], sound: true } },
    { defaults: { ...full, events: {} } },
    { defaults: { ...full, events: [{ ...mention, event: 'nope' }] } },
    // Known to the app, but hidden by its own switch.
    { defaults: { ...full, events: [{ ...mention, event: 'incoming_call' }] } },
    { defaults: { ...full, events: [mention, mention] } },
    { defaults: { ...full, events: [{ ...mention, push: 'yes' }] } },
    { defaults: { ...full, events: [{ ...mention, user_id: 'x' }] } },
    { defaults: { ...full, sound: 1 } }, { defaults: { ...full, sound_volume: 101 } }, { defaults: { ...full, sound_volume: '40' } },
  ])('refuses %j', (body) => {
    expect(() => parseMemberAlertDefaultsInput(body, visible)).toThrow(MemberAlertDefaultsError);
  });
});

describe('storedMemberAlertDefaults', () => {
  it.each([null, undefined, 'x', 3, []])('reads %j as none', (json) => {
    expect(storedMemberAlertDefaults(json, visible)).toBeNull();
  });

  it('drops hidden, unknown and malformed events, and falls back to no sound at 70', () => {
    const row = { in_app: true, email: true, push: false };
    expect(storedMemberAlertDefaults({ events: { incoming_call: row, nope: row, mention: { ...row, push: 1 }, sla_breach: row }, sound: 'yes', sound_volume: 900 }, visible))
      .toEqual({ events: [{ event: 'sla_breach', ...row }], sound: false, sound_volume: 70 });
    expect(storedMemberAlertDefaults({ events: [] }, visible)).toEqual({ events: [], sound: false, sound_volume: 70 });
  });
});

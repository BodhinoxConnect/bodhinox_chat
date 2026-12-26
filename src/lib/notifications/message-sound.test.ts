import { describe, expect, it } from 'vitest';
import { messageSoundEnabled, MessageSoundError, parseMessageSoundInput, rowToSound } from './message-sound';

describe('message sound (v3.0-g)', () => {
  it('is on only for exactly true', () => {
    expect(messageSoundEnabled({ MESSAGE_SOUND_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1']) expect(messageSoundEnabled({ MESSAGE_SOUND_ENABLED: value })).toBe(false);
  });

  it('accepts on or off with a whole volume from 0 to 100', () => {
    for (const volume of [0, 55, 100]) expect(parseMessageSoundInput({ enabled: true, volume })).toEqual({ enabled: true, volume });
  });

  it.each([null, [], 'on', {}, { enabled: true }, { volume: 50 }, { enabled: true, volume: 50, user_id: 'x' }, { enabled: 'true', volume: 50 },
    { enabled: true, volume: -1 }, { enabled: true, volume: 101 }, { enabled: true, volume: 50.5 }, { enabled: true, volume: '50' }])('refuses %j', (body) => {
    expect(() => parseMessageSoundInput(body)).toThrow(MessageSoundError);
  });

  it('reads a member who never chose as off at 70', () => {
    expect(rowToSound(undefined)).toEqual({ enabled: false, volume: 70 });
    expect(rowToSound({ sound_enabled: null, sound_volume: null })).toEqual({ enabled: false, volume: 70 });
    expect(rowToSound({ sound_enabled: true, sound_volume: 0 })).toEqual({ enabled: true, volume: 0 });
  });
});

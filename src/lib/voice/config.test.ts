import { describe, expect, it } from 'vitest';
import { entitlementsFromTerms } from '@/lib/billing/entitlements';
import {
  DEFAULT_VOICE_SPEED, effectiveMaxCallSeconds, isListedSpeed, isListedVoice, isVoiceLanguage, VOICE_OPTIONS, VOICE_SPEEDS, voiceConsentNeeded, voiceMinutesIncluded,
  voiceSettingsOrDefault,
} from './config';

const terms = (limits: Record<string, unknown>) =>
  entitlementsFromTerms({ planId: 'p', planName: 'P', versionId: null, version: null, features: {}, limits });

describe('voice config', () => {
  it('reads a missing settings row as off, and keeps a stored one', () => {
    expect(voiceSettingsOrDefault(null).enabled).toBe(false);
    expect(voiceSettingsOrDefault(undefined).retention_days).toBe(90);
    const row = { enabled: true, recording_mode: 'off' as const, retention_days: 30, default_max_call_seconds: 120 };
    expect(voiceSettingsOrDefault(row)).toEqual(row);
  });

  it('allows only the approved languages', () => {
    for (const code of ['hi-IN', 'en-IN', 'te-IN']) expect(isVoiceLanguage(code)).toBe(true);
    for (const code of ['ta-IN', 'en-US', 'hi-in', 'hi', '', null, undefined]) expect(isVoiceLanguage(code)).toBe(false);
  });

  it('limits a call to the smaller of the profile and 900 seconds', () => {
    expect(effectiveMaxCallSeconds(600, 300)).toBe(600);
    expect(effectiveMaxCallSeconds(1200, 300)).toBe(900);
    expect(effectiveMaxCallSeconds(null, 240)).toBe(240);
    expect(effectiveMaxCallSeconds(null, 5000)).toBe(900);
    expect(effectiveMaxCallSeconds(null)).toBe(300);
    expect(effectiveMaxCallSeconds(10, 300)).toBe(60);
  });

  it('reads missing and null included minutes as 0, never as unlimited', () => {
    expect(voiceMinutesIncluded(terms({}))).toBe(0);
    expect(voiceMinutesIncluded(terms({ voice_minutes_included: null }))).toBe(0);
    expect(voiceMinutesIncluded({ limits: { ...terms({}).limits, voice_minutes_included: 120 } })).toBe(120);
  });

  it('lists a voice for its own language only, and always the tested one (ca1-e)', () => {
    expect(isListedVoice(null, 'hi-IN')).toBe(true);
    expect(isListedVoice('nobody', 'hi-IN')).toBe(false);
    for (const voice of VOICE_OPTIONS) {
      expect(isVoiceLanguage(voice.language)).toBe(true);
      expect(isListedVoice(voice.name, voice.language)).toBe(true);
    }
  });

  it('lists speeds the database can hold, normal among them (ca1-e)', () => {
    expect(isListedSpeed(DEFAULT_VOICE_SPEED)).toBe(true);
    expect(isListedSpeed(1.5)).toBe(false);
    for (const { value } of VOICE_SPEEDS) expect(value >= 0.5 && value <= 2 && Math.round(value * 100) / 100 === value).toBe(true);
  });

  it('asks for the confirmation once, and again when recording is turned back on (ca1-e)', () => {
    const at = '2026-12-20T10:00:00.000Z', on = { enabled: true, recording_mode: 'on' as const };
    expect(voiceConsentNeeded({ recording_mode: 'on', consent_confirmed_at: null }, on)).toBe(true);
    expect(voiceConsentNeeded({ recording_mode: 'on', consent_confirmed_at: at }, on)).toBe(false);
    expect(voiceConsentNeeded({ recording_mode: 'off', consent_confirmed_at: at }, on)).toBe(true);
    expect(voiceConsentNeeded({ recording_mode: 'on', consent_confirmed_at: null }, { ...on, enabled: false })).toBe(false);
    expect(voiceConsentNeeded({ recording_mode: 'on', consent_confirmed_at: null }, { ...on, recording_mode: 'off' })).toBe(false);
  });
});

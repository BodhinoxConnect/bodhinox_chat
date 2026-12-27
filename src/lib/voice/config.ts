/**
 * AI calling values that live in code (ca1-a). The database checks only shapes and ranges, so taking a language out
 * needs no migration. Values marked "assumed" are not yet confirmed by the owner.
 */
import type { Entitlements } from '@/lib/billing/entitlements';

/** Approved by the owner, 23 December 2026. A language that fails its test is taken out of this list. */
export const VOICE_LANGUAGES = ['hi-IN', 'en-IN', 'te-IN'] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];
export const DEFAULT_VOICE_LANGUAGE: VoiceLanguage = 'en-IN';

export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return (VOICE_LANGUAGES as readonly unknown[]).includes(value);
}

/** The range the voice_calls.max_call_seconds CHECK allows. 15 minutes maximum: assumed. */
export const MIN_CALL_SECONDS = 60;
export const MAX_CALL_SECONDS = 900;

export interface VoiceSettings {
  enabled: boolean;
  recording_mode: 'off' | 'on';
  retention_days: number;
  default_max_call_seconds: number;
}

/** The column defaults of voice_settings (recording on, 90 days, 5 minutes: assumed), but never "enabled". */
export const VOICE_SETTINGS_DEFAULTS: Readonly<VoiceSettings> = {
  enabled: false, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300,
};

/** A workspace without a voice_settings row has voice off. */
export function voiceSettingsOrDefault<T extends VoiceSettings>(row: T | null | undefined): T | VoiceSettings {
  return row ?? { ...VOICE_SETTINGS_DEFAULTS };
}

/** The limit copied to a call at its start: the agent profile's, else the workspace's, and never above 900. */
export function effectiveMaxCallSeconds(profileSeconds: number | null | undefined,
  workspaceSeconds: number = VOICE_SETTINGS_DEFAULTS.default_max_call_seconds): number {
  return Math.max(MIN_CALL_SECONDS, Math.min(MAX_CALL_SECONDS, profileSeconds ?? workspaceSeconds));
}

/**
 * Minutes a month the plan fee covers. The only reader of this limit: a missing or null limit means "unlimited"
 * everywhere else in the app, and here it must mean none. An allowance, never a cap.
 */
export function voiceMinutesIncluded(entitlements: Pick<Entitlements, 'limits'>): number {
  return entitlements.limits.voice_minutes_included ?? 0;
}

/**
 * ca3-b: why we need something for a phone number, or said no (voice_line_requests.reason_code). Staff choose one of these; the customer reads
 * Voice.lines.request.reasons in messages. Any other code reads as "other".
 */
export const LINE_REASONS = ['document_missing', 'document_unreadable', 'document_not_accepted', 'name_mismatch', 'details_missing', 'area_not_available', 'not_possible'] as const;

/** ca3-d1: the codes of a complaint about an AI call (voice_complaints), for the workspace and for our staff. */
export const COMPLAINT_KINDS = ['unwanted_call', 'ai_not_said', 'wrong_information', 'privacy', 'other'] as const;
/** Who sent it: the person called, a phone company, an authority. */
export const COMPLAINT_SOURCES = ['caller', 'operator', 'authority', 'other'] as const;
export const COMPLAINT_RESULTS = ['solved', 'not_ours', 'not_true'] as const;

/** ca3-f: the codes and the highest count of a checked call (voice_call_checks). */
export const CHECK_TASKS = ['done', 'not_done', 'none'] as const;
export const CHECK_OPT_OUTS = ['none', 'honoured', 'missed'] as const;
export const CHECK_MAX = 20;

// ---- what the voice screens may save (ca1-e) ------------------------------------------------------------------------

/** The range of the voice_settings.retention_days CHECK. */
export const MIN_VOICE_RETENTION_DAYS = 7;
export const MAX_VOICE_RETENTION_DAYS = 365;
/** Characters, as the voice_agent_profiles.greeting CHECK counts them. */
export const VOICE_GREETING_MAX = 300;
/** The names of voice_settings.words (ca2-d), as docs/voice-internal/voice-internal-v1.md gives the limits. */
export const VOICE_WORDS_MAX = 30;
export const VOICE_WORD_MAX = 40;
export const VOICE_SAY_MAX = 60;
export const VOICE_FORMALITIES = ['polite', 'formal', 'casual'] as const;
export type VoiceFormality = (typeof VOICE_FORMALITIES)[number];

/** A voice speaks one language: after a switch the service uses the tested voice of the new language. */
export interface VoiceOption { name: string; language: VoiceLanguage }
/** Empty until ca1-c has tested voices: only "Tested voice of this language" (null) can be saved. */
export const VOICE_OPTIONS: readonly VoiceOption[] = [];

export interface VoiceSpeed { id: 'slower' | 'normal' | 'faster'; value: number }
/** Only normal until ca1-c has tested the others. */
export const VOICE_SPEEDS: readonly VoiceSpeed[] = [{ id: 'normal', value: 1 }];
export const DEFAULT_VOICE_SPEED = 1;

/** Null (the tested voice) or a listed voice of this very language. */
export function isListedVoice(name: string | null, language: VoiceLanguage): boolean {
  return name === null || VOICE_OPTIONS.some((voice) => voice.name === name && voice.language === language);
}
export const isListedSpeed = (value: number): boolean => VOICE_SPEEDS.some((speed) => speed.value === value);

/**
 * Must an admin confirm (again) that callers are told? Only with voice and recording both on: when nobody has, or when this save
 * turns recording back on. The database refuses only the first case.
 */
export function voiceConsentNeeded(stored: { recording_mode: 'off' | 'on'; consent_confirmed_at: string | null },
  next: { enabled: boolean; recording_mode: 'off' | 'on' }): boolean {
  return next.enabled && next.recording_mode === 'on' && (stored.consent_confirmed_at === null || stored.recording_mode === 'off');
}

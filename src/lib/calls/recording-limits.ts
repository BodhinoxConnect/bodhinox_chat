/** Call recording (v2.0-e): chunk, size, time and rate limits, shared by the browser, the routes and the jobs. */

/** The browser uploads what it recorded every 5 seconds. */
export const RECORDING_CHUNK_MS = 5_000;
export const RECORDING_BITRATE = 32_000;
export const MAX_CHUNK_BYTES = 262_144;
/** About 2 hours 5 minutes; the CHECK constraints of whatsapp_call_recordings hold the same two ceilings. */
export const MAX_CHUNKS = 1_500;
export const MAX_RECORDING_BYTES = 33_554_432;

/** Chunks still on their way are taken this long after the call ended. */
export const UPLOAD_GRACE_SECONDS = 120;
/** More chunks than this waiting in the tab (about 5 minutes): the recording stops and is kept as partial. */
export const UPLOAD_BACKLOG_MAX = 60;

/** The hourly sweep finishes a recording whose call ended this long ago (the tab was closed or crashed). */
export const STALE_RECORDING_MINUTES = 15;
/** ... or that started this long ago, whatever the call says (longer than the 4-hour sweep of live calls). */
export const STALE_RECORDING_HOURS = 5;
export const STALE_PROCESSING_MINUTES = 30;
export const FAILED_AFTER_HOURS = 24;
export const RECORDING_SWEEP_BATCH = 200;

/** The recording is given up when the browser has not let the sound through after this long. */
export const AUDIO_START_MS = 3_000;
/** One play asks for the first byte several times (and again on a jump back to the start): audited once in this time. */
export const PLAY_AUDIT_MINUTES = 5;

export const DEFAULT_RETENTION_DAYS = 90;
export const MIN_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 365;
export const NOTICE_TEXT_MAX = 500;

export const RECORDING_MODES = ['off', 'all', 'ask'] as const;
export type RecordingMode = (typeof RECORDING_MODES)[number];

/** PUT chunks, per member (two calls at one chunk per 5 s, plus catching up after a network drop). */
export const RECORDING_CHUNK_LIMIT = { limit: 90, windowMs: 60_000 };
/** GET playback, per member (the player asks for ranges). */
export const RECORDING_PLAY_LIMIT = { limit: 120, windowMs: 60_000 };
/** GET transcript?state=1, per member: pages waiting for texts. Apart from reading a text, which uses RECORDING_PLAY_LIMIT. */
export const TRANSCRIPT_STATE_LIMIT = { limit: 120, windowMs: 60_000 };

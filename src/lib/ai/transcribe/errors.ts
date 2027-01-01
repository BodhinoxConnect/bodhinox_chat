// Why a voice note or a call recording could not be written out. The code is all that is stored, logged or shown: never the provider's
// message, a URL, a key or any spoken text.

export const TRANSCRIBE_ERROR_CODES = ['too_large', 'too_long', 'unsupported', 'media_missing', 'media_expired', 'not_configured',
  'switched_off', 'quota', 'member_limit', 'timeout', 'unavailable', 'provider_error'] as const;
export type TranscribeErrorCode = (typeof TRANSCRIBE_ERROR_CODES)[number];

export class TranscribeError extends Error {
  /** Worth another try later (network, 429, 5xx, timeout, an answer that was cut off); any other code stays the same on a retry. */
  readonly transient: boolean;
  /** `billed`: the provider did the work, so its tokens count although there is no transcript. */
  constructor(readonly code: TranscribeErrorCode, readonly billed = false) {
    super(code);
    this.name = 'TranscribeError';
    this.transient = code === 'timeout' || code === 'unavailable';
  }
}

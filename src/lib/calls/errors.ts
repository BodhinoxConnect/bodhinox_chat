/** A refused call action (v2.0-b) with the HTTP status the route answers. Carries codes only, never Meta's text. */
export type CallErrorCode =
  | 'not_found' | 'claimed' | 'ended' | 'not_claimed' | 'already_answering' | 'refused' | 'disconnected' | 'invalid'
  // Call history (v2.0-d)
  | 'invalid_filter' | 'invalid_cursor' | 'too_many';

export class CallError extends Error {
  constructor(readonly code: CallErrorCode, readonly status: number, readonly metaErrorCode?: number) {
    super(code);
    this.name = 'CallError';
  }
}

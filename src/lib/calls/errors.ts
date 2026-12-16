/** A refused call action (v2.0-b) with the HTTP status the route answers. Carries codes only, never Meta's text. */
export type CallErrorCode =
  | 'not_found' | 'claimed' | 'ended' | 'not_claimed' | 'already_answering' | 'refused' | 'disconnected' | 'invalid'
  // Call history (v2.0-d)
  | 'invalid_filter' | 'invalid_cursor' | 'too_many'
  // Call permissions and calling the customer (v2.0-c)
  | 'conversation_not_found' | 'calling_off' | 'contact_blocked' | 'contact_opted_out' | 'no_address' | 'already_granted'
  | 'limit_24h' | 'limit_7d' | 'window_closed' | 'invalid_message' | 'no_permission' | 'busy' | 'check_failed'
  | 'workspace_blocked' | 'invalid_template'
  // Sending a ringing call to a teammate, and joining a live call (v2.0-h)
  | 'target_unavailable' | 'bridge_exists' | 'bridge_expired' | 'bridge_state';

export class CallError extends Error {
  constructor(readonly code: CallErrorCode, readonly status: number, readonly metaErrorCode?: number) {
    super(code);
    this.name = 'CallError';
  }
}

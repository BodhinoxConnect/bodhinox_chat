/** Call transcripts (v2.0-e2): limits and the state shown for a call, shared by the browser, the routes and the job. */

/** A longer recording is not written out; it still plays. */
export const CALL_TRANSCRIPT_MAX_SECONDS = 1_200;
/** The CHECK on whatsapp_call_transcripts.text; 20 minutes of fast speech is less than half. */
export const CALL_TRANSCRIPT_MAX_CHARS = 60_000;
export const CALL_TRANSCRIPT_TIMEOUT_MS = 180_000;
/**
 * One still pending this long after it was asked for, or after its job last started, is shown as failed and may be asked
 * for again. Generous, because transcripts are written one at a time and may wait in the queue.
 */
export const CALL_TRANSCRIPT_STALE_MINUTES = 120;
/** How often one recording may be asked for (requests CHECK). */
export const CALL_TRANSCRIPT_MAX_REQUESTS = 5;
/** Reasons a second try cannot change. */
export const FINAL_TRANSCRIPT_ERRORS: readonly string[] = ['too_long', 'too_large', 'unsupported', 'media_missing'];

export type CallTranscriptStatus = 'none' | 'pending' | 'ready' | 'empty' | 'failed';
/** What the call list says about a transcript. Never the text. */
export interface CallTranscriptState { status: CallTranscriptStatus; error: string | null; can_request: boolean }

export interface TranscriptStateRow {
  /** Null when nobody asked yet. */
  status: Exclude<CallTranscriptStatus, 'none'> | null;
  error_code: string | null;
  requests: number | null;
  stale: boolean | null;
}

/** `available`: new transcripts can be made for this workspace now. */
export function transcriptState(row: TranscriptStateRow, available: boolean): CallTranscriptState {
  const status = row.status === null ? 'none' : row.status === 'pending' && row.stale ? 'failed' : row.status;
  const error = status !== 'failed' ? null : row.status === 'pending' ? 'timeout' : row.error_code;
  const open = status === 'none' || (status === 'failed' && (row.requests ?? 0) < CALL_TRANSCRIPT_MAX_REQUESTS && !FINAL_TRANSCRIPT_ERRORS.includes(error ?? ''));
  return { status, error, can_request: available && open };
}

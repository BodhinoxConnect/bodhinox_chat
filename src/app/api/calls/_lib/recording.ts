// Shared by the call recording routes (v2.0-e): the error shape and the byte range of a playback request.
import { RecordingError } from '@/lib/calls/recordings';
import { failure, json } from './guard';

export function recordingFailure(error: unknown): Response {
  if (error instanceof RecordingError) {
    return json({ error: error.code, code: error.code, ...(error.next !== undefined ? { next: error.next } : {}) }, error.status);
  }
  return failure(error);
}

/** One `bytes=a-b` or `bytes=a-` range of a file of `size` bytes; null (the whole file) for anything else. */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d{1,12})-(\d{0,12})$/.exec(header?.trim() ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  return start >= size ? 'unsatisfiable' : { start, end };
}

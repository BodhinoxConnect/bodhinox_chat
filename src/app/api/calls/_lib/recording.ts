// Shared by the call recording routes (v2.0-e): the error shape.
import { RecordingError } from '@/lib/calls/recordings';
import { failure, json } from './guard';

export function recordingFailure(error: unknown): Response {
  if (error instanceof RecordingError) {
    return json({ error: error.code, code: error.code, ...(error.next !== undefined ? { next: error.next } : {}) }, error.status);
  }
  return failure(error);
}

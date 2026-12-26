/**
 * Thrown by a checkpointed stage or a dispatchOnce send that failed before it could have sent or queued
 * anything (a pure read failed). A stage's checkpoint is released and the job retries normally; an intent is
 * 'failed', which retryRejected may claim again. Never throw it after a send may have happened.
 * In a file of its own (dispatch.ts exports it too), so that an error class can extend it without loading dispatch.ts.
 */
export class NotDispatchedError extends Error { constructor(message: string) { super(message); this.name = 'NotDispatchedError'; } }

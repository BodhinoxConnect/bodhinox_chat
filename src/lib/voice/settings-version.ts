/**
 * The version check of the lists that several admins edit (ca2-e): the fields an agent listens for, its actions and the names to
 * hear and say. A read gives the version, a save sends it back, and a save of an older version is refused. Server only.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

/** Of the value as stored, never as shown: a deleted custom field or a bad word is hidden from the screen. No row: the column defaults. */
export const settingsVersion = (stored: unknown): string => createHash('sha256').update(JSON.stringify(stored)).digest('hex').slice(0, 16);

/** `version` in the body of a save. */
export const versionSchema = z.string().regex(/^[0-9a-f]{16}$/);

/** A refusal the route may show: a code only. */
export class SettingsChangedError extends Error {
  readonly code = 'changed_elsewhere';
  readonly status = 409;
  constructor() {
    super('changed_elsewhere');
    this.name = 'SettingsChangedError';
  }
}

/** Call it with the row locked, before anything is written. */
export function requireVersion(current: string, sent: string): void {
  if (current !== sent) throw new SettingsChangedError();
}

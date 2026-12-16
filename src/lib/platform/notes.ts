// Private staff notes about a workspace (platform_workspace_notes): text Bodhinox staff write about the account,
// never copied customer content. Any console role may read and add; only the author may delete. Added and deleted
// notes are recorded in the platform audit trail by id and length (never the text) and are not shown to the
// workspace. Server only.

import { z } from 'zod';
import type { PlatformAdmin, PlatformWorkspaceNote, PlatformWorkspaceNoteView } from '@/types/platform';
import { platformNoteAdd, platformNoteDelete, platformNotes } from './db';

export const NOTE_MAX = 2000;

/** POST body { body: 1..2000 characters after trimming }. Unknown keys are refused. */
const noteSchema = z.strictObject({ body: z.string().trim().min(1).max(NOTE_MAX) });

export function parseNote(body: unknown): string | null {
  const parsed = noteSchema.safeParse(body);
  return parsed.success ? parsed.data.body : null;
}

const view = (admin: PlatformAdmin) => (note: PlatformWorkspaceNote): PlatformWorkspaceNoteView =>
  ({ ...note, mine: note.authorEmail === admin.email.trim().toLowerCase() });

export const listNotes = async (admin: PlatformAdmin, accountId: string): Promise<PlatformWorkspaceNoteView[]> =>
  (await platformNotes(accountId)).map(view(admin));

export const addNote = async (admin: PlatformAdmin, accountId: string, body: string): Promise<PlatformWorkspaceNoteView> =>
  view(admin)(await platformNoteAdd(accountId, admin.email, body));

/** False when the note does not exist or another admin wrote it. */
export const deleteNote = (admin: PlatformAdmin, noteId: string): Promise<boolean> => platformNoteDelete(noteId, admin.email);

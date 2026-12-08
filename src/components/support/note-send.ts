// Khaga Support: sending the member's saved page notes ("Send" on the annotate bar and on Home).
// The notes become the message: one note is its own text, several are a numbered list, and the
// optional extra line follows. Bug and feature notes go straight to the Bodhinox team as a ticket
// (POST /api/support/conversations with handoff, so Khaga does not answer first); up to 5 questions
// go to Khaga, who answers first. A message takes at most 5 notes (5 screenshots, the per-message
// file limit), so more notes go as several messages to the same thread. Each batch keeps one clientRef
// per set of notes, so a retry after a lost answer lands once.

import type { ReportKind } from "@/lib/support/annotation-location";
import { SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import { SUPPORT_LIMITS, type SupportTopic } from "@/lib/support/support-input";
import { SupportApiError, type HandoffPageView, type OutgoingMessage, type SupportMessageView, type SupportThread } from "./support-api";

/** What the helpers need of a note (a saved draft). */
export interface SendableNote { id: string; note: string; details: { report?: { kind: ReportKind | null } | null } }
export type NotesRoute = "team" | "khaga";

const BATCH = SUPPORT_FILE_LIMITS.filesPerMessage;
const LINE = 200;

const kindOf = (d: { report?: { kind: ReportKind | null } | null }): ReportKind => d.report?.kind ?? "bug";
/** A note's kind; a note without one counts as a bug, so it reaches a person. */
export const noteKind = (note: SendableNote): ReportKind => kindOf(note.details);

const topicOf = (kinds: ReportKind[]): SupportTopic =>
  kinds.includes("bug") ? "broken" : kinds.includes("idea") ? "idea" : "question";

/** The ticket's topic: any bug is "broken", else any feature is "idea", else "question". */
export const notesTopic = (notes: SendableNote[]): SupportTopic => topicOf(notes.map(noteKind));

/** Khaga answers first only when every note is a question and they fit one message; else the team. */
export const notesRoute = (notes: SendableNote[]): NotesRoute =>
  notes.length > 0 && notes.length <= BATCH && notes.every((n) => noteKind(n) === "question") ? "khaga" : "team";

/** The notes in order, in groups of 5 (one message each). */
export function noteBatches<T>(notes: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < notes.length; i += BATCH) out.push(notes.slice(i, i + BATCH));
  return out;
}

const oneLine = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > LINE ? `${line.slice(0, LINE - 1).trimEnd()}…` : line;
};

/** The message for one batch: the note's text, or numbered one-line notes; then the extra line. Never empty. */
export function notesMessage(batch: Pick<SendableNote, "note">[], extra?: string | null): string {
  const notes = batch.length === 1 ? batch[0].note.trim() : batch.map((n, i) => `${i + 1}. ${oneLine(n.note)}`).join("\n");
  const more = extra?.trim() ?? "";
  const text = [notes, more].filter(Boolean).join("\n\n").slice(0, SUPPORT_LIMITS.message).trim();
  return text || "Page notes";
}

/** The topic a thread's page notes imply (the member's messages only), or null for a plain chat. */
export function threadTopic(messages: Pick<SupportMessageView, "author" | "annotations">[]): SupportTopic | null {
  const kinds = messages.filter((m) => m.author === "member").flatMap((m) => m.annotations ?? []).map(kindOf);
  return kinds.length ? topicOf(kinds) : null;
}

export class NoteSendError extends Error {
  constructor(readonly code: string, readonly id: string | null, readonly sent: string[]) {
    super(code);
    this.name = "NoteSendError";
  }
}

export interface NoteSendApi {
  start: (m: OutgoingMessage) => Promise<{ id: string; thread: SupportThread }>;
  send: (id: string, m: OutgoingMessage) => Promise<{ thread: SupportThread }>;
}

/**
 * Sends the notes as one or more messages. The first starts the thread (with the hand-off on the team
 * route) unless threadId names one already (an earlier send that went part way); the rest are added to
 * it. onSent runs after each batch with its note ids. Throws NoteSendError with the thread id (if any)
 * and the note ids already sent.
 */
export async function sendNotes(api: NoteSendApi, { notes, extra, page, threadId, refFor, onSent, testCaseId }: {
  notes: SendableNote[]; extra?: string | null; page: HandoffPageView; threadId: string | null;
  refFor: (ids: string[]) => string; onSent?: (ids: string[]) => void;
  /** A checked Quality Hub test case id: it goes with every message that carries a bug note. */
  testCaseId?: string | null;
}): Promise<{ id: string; thread: SupportThread; sent: string[] }> {
  const route = notesRoute(notes);
  const batches = noteBatches(notes);
  let id = threadId;
  let thread: SupportThread | null = null;
  const sent: string[] = [];
  for (const [i, batch] of batches.entries()) {
    const draftIds = batch.map((n) => n.id);
    // The extra line goes once, with the message that starts the thread.
    const body: OutgoingMessage = {
      message: notesMessage(batch, i === 0 && threadId === null ? extra : null), attachmentIds: [], draftIds, clientRef: refFor(draftIds),
      ...(testCaseId && batch.some((n) => noteKind(n) === "bug") ? { testCaseId } : {}),
    };
    try {
      if (id === null) {
        const r = await api.start(route === "team" ? { ...body, handoff: { topic: notesTopic(notes), page } } : body);
        id = r.id;
        thread = r.thread;
      } else {
        thread = (await api.send(id, body)).thread;
      }
    } catch (error) {
      throw new NoteSendError(error instanceof SupportApiError ? error.code : "failed", id, [...sent]);
    }
    sent.push(...draftIds);
    onSent?.(draftIds);
  }
  if (id === null || thread === null) throw new NoteSendError("invalid", null, []);
  return { id, thread, sent };
}

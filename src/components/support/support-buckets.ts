// Where a Khaga Support conversation goes in the lists (the panel's Messages tab and the /support page),
// and which one chip it shows. Pure: it reads the server's view only and writes nothing. A Khaga-only chat
// Khaga answered counts as resolved here for display; writing again brings it back up.
//   waiting   the viewer's own thread needs them: the team asked (pending) or wrote last, or Khaga
//             could not answer and a person is needed. A teammate's thread is never here (only its
//             author can reply).
//   open      with the team or with Khaga.
//   resolved  resolved, or answered by Khaga.

import type { SupportAttachmentView, SupportConversationView, SupportMessageView } from "./support-api";
import type { SupportTopic } from "@/lib/support/support-input";
import { ticketChip } from "./support-files";

export type SupportBucket = "waiting" | "open" | "resolved";
export type SupportState = "ticket" | "sent" | "resolved" | "needsPerson" | "answered" | "withKhaga";

type Row = Pick<SupportConversationView,
  "status" | "handedOff" | "own" | "ticketKey" | "ticketStatus" | "assigneeName" | "lastAuthor" | "previewNotice">;

const couldNotAnswer = (c: Pick<SupportConversationView, "previewNotice">) =>
  c.previewNotice === "no_answer" || c.previewNotice === "unavailable";

export function bucketOf(c: Row): SupportBucket {
  if (c.status === "resolved") return "resolved";
  if (c.handedOff) return c.own && (c.ticketStatus === "pending" || c.lastAuthor === "staff") ? "waiting" : "open";
  if (couldNotAnswer(c)) return c.own ? "waiting" : "open";
  if (c.lastAuthor === "khaga") return "resolved";
  return "open";
}

export function stateOf(c: Row): SupportState {
  if (ticketChip(c) !== null) return "ticket";
  if (c.status === "resolved") return "resolved";
  if (c.handedOff) return "sent";
  if (couldNotAnswer(c)) return "needsPerson";
  if (c.lastAuthor === "khaga") return "answered";
  return "withKhaga";
}

export interface SupportGroups<T> { waiting: T[]; open: T[]; resolved: T[] }

/** The three sections, each in the server's order (newest activity first). */
export function groupConversations<T extends Row>(list: readonly T[]): SupportGroups<T> {
  const out: SupportGroups<T> = { waiting: [], open: [], resolved: [] };
  for (const c of list) out[bucketOf(c)].push(c);
  return out;
}

/** How many resolved conversations have something unseen. */
export const resolvedNew = (list: readonly (Row & { unread: boolean })[]) =>
  list.filter((c) => c.unread && bucketOf(c) === "resolved").length;

export interface SupportFilter {
  status: "all" | SupportBucket;
  topic: SupportTopic | "all";
  scope: "mine" | "everyone";
  query: string;
}

export const NO_FILTER: SupportFilter = { status: "all", topic: "all", scope: "everyone", query: "" };

/** The rows the filters keep, in the browser over the rows the server returned (a new array). */
export function filterConversations<T extends SupportConversationView>(list: readonly T[], f: SupportFilter): T[] {
  const q = f.query.trim().toLowerCase();
  return list.filter((c) =>
    (f.status === "all" || bucketOf(c) === f.status)
    && (f.topic === "all" || c.topic === f.topic)
    && (f.scope === "everyone" || c.own)
    && (!q || [c.subject, c.ticketKey, c.preview, c.authorName].some((v) => !!v && v.toLowerCase().includes(q))));
}

/** The conversation Home shows: the first waiting, else the first open, else the newest, else none. */
export function pickRecent<T extends Row>(list: readonly T[]): T | null {
  return list.find((c) => bucketOf(c) === "waiting") ?? list.find((c) => bucketOf(c) === "open") ?? list[0] ?? null;
}

type Annotation = NonNullable<SupportMessageView["annotations"]>[number];

/** Where the thread was raised from: the first page note of the first member message that has one. */
export function raisedFrom(messages: readonly SupportMessageView[]): { path: string; crumbs: string[] } | null {
  const a = messages.find((m) => m.author === "member" && m.annotations?.length)?.annotations?.[0];
  return a ? { path: a.path, crumbs: a.location?.crumbs ?? [] } : null;
}

/** Every page note in the thread, oldest first. */
export const threadNotes = (messages: readonly SupportMessageView[]): Annotation[] =>
  messages.flatMap((m) => m.annotations ?? []);

/** Every file and screenshot in the thread, oldest first. */
export const threadFiles = (messages: readonly SupportMessageView[]): SupportAttachmentView[] =>
  messages.flatMap((m) => m.attachments);

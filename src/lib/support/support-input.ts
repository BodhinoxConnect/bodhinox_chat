// Khaga Support request bodies and their limits. No server imports: the messenger uses the same
// limits. Every field is bounded; anything else in a body is refused.

export const SUPPORT_LIMITS = {
  message: 2000,
  staffMessage: 4000,
  subject: 80,
  annotations: 30,
  annotationNote: 1000,
  annotationPath: 300,
  annotationElement: 120,
  annotationSelector: 500,
} as const;

/** A page annotation as attached to a message: where, which control, and what the member wrote. */
export interface SupportAnnotation {
  path: string;
  element: string;
  note: string;
  selector: string;
}

export type SupportStatus = 'bot' | 'open' | 'resolved';
export type SupportAuthor = 'member' | 'khaga' | 'staff';
export type KhagaNotice = 'no_answer' | 'unavailable' | 'handed_off';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isSupportId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

const plain = (body: unknown, keys: readonly string[]): Record<string, unknown> | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  return Object.keys(b).every((k) => keys.includes(k)) ? b : null;
};

/** Trimmed text of 1..max characters (line breaks kept, runs of blank lines folded), or null. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const text = v.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return text.length >= 1 && text.length <= max ? text : null;
}

/** One annotation, or null when a field is missing, too long or the path is not an app path. */
export function parseAnnotation(v: unknown): SupportAnnotation | null {
  const a = plain(v, ['path', 'element', 'note', 'selector', 'id', 'createdAt']);
  if (!a) return null;
  const path = cleanText(a.path, SUPPORT_LIMITS.annotationPath);
  const element = cleanText(a.element, SUPPORT_LIMITS.annotationElement);
  const note = cleanText(a.note, SUPPORT_LIMITS.annotationNote);
  const selector = cleanText(a.selector, SUPPORT_LIMITS.annotationSelector);
  if (!path || !element || !note || !selector) return null;
  // A path inside this app only: never a full URL, never a query string (it may carry ids or tokens).
  if (!path.startsWith('/') || path.startsWith('//') || /[?#\s]/.test(path)) return null;
  if (/[\n]/.test(element) || /[\n]/.test(selector)) return null;
  return { path, element, note, selector };
}

/** Annotations of a body: absent -> null; any invalid entry or more than the limit -> undefined (refuse). */
export function parseAnnotations(v: unknown): SupportAnnotation[] | null | undefined {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > SUPPORT_LIMITS.annotations) return undefined;
  if (v.length === 0) return null;
  const list = v.map(parseAnnotation);
  return list.every((a): a is SupportAnnotation => !!a) ? list : undefined;
}

export interface MemberMessageInput {
  message: string;
  annotations: SupportAnnotation[] | null;
  /** The browser's id for this send, so a retried request lands once. */
  clientRef: string | null;
}

/** { message, annotations?, clientRef? } or null. */
export function parseMemberMessage(body: unknown): MemberMessageInput | null {
  const b = plain(body, ['message', 'annotations', 'clientRef']);
  if (!b) return null;
  const message = cleanText(b.message, SUPPORT_LIMITS.message);
  const annotations = parseAnnotations(b.annotations);
  if (!message || annotations === undefined) return null;
  if (b.clientRef !== undefined && b.clientRef !== null && !isSupportId(b.clientRef)) return null;
  return { message, annotations, clientRef: (b.clientRef as string | undefined)?.toLowerCase() ?? null };
}

export type MemberAction = 'seen' | 'handoff' | 'resolve';
/** { action: 'seen' | 'handoff' | 'resolve' } or null. */
export function parseMemberAction(body: unknown): MemberAction | null {
  const b = plain(body, ['action']);
  return b && (b.action === 'seen' || b.action === 'handoff' || b.action === 'resolve') ? b.action : null;
}

/** A conversation subject from its first message: the first line, at most SUPPORT_LIMITS.subject characters. */
export function subjectOf(message: string): string {
  const line = message.split('\n').map((l) => l.trim()).find(Boolean) ?? message.trim();
  return line.length > SUPPORT_LIMITS.subject ? `${line.slice(0, SUPPORT_LIMITS.subject - 1).trimEnd()}…` : line;
}

/** Staff reply { message } or null. */
export function parseStaffReply(body: unknown): string | null {
  const b = plain(body, ['message']);
  return b ? cleanText(b.message, SUPPORT_LIMITS.staffMessage) : null;
}

/** Staff status change { status: 'open' | 'resolved' } or null. */
export function parseStaffStatus(body: unknown): 'open' | 'resolved' | null {
  const b = plain(body, ['status']);
  return b && (b.status === 'open' || b.status === 'resolved') ? b.status : null;
}

export const SUPPORT_INBOX_FILTERS = ['waiting', 'open', 'resolved', 'all'] as const;
export type SupportInboxFilter = (typeof SUPPORT_INBOX_FILTERS)[number];
export const isInboxFilter = (v: unknown): v is SupportInboxFilter =>
  typeof v === 'string' && (SUPPORT_INBOX_FILTERS as readonly string[]).includes(v);

// Khaga Support request bodies and their limits. No server imports: the messenger uses the same
// limits. Every field is bounded; anything else in a body is refused. The optional location fields
// of a note (location, locator, page, errors, report) are cleaned, never refused (annotation-location.ts).

import { cleanDetails, DETAIL_KEYS, type AnnotationDetails } from './annotation-location';
import { TEST_CASE_ID } from './quality-hub';

export const SUPPORT_LIMITS = {
  message: 2000,
  staffMessage: 4000,
  subject: 80,
  // support-link/v1: at most 20 annotations on one message.
  annotations: 20,
  annotationNote: 1000,
  annotationPath: 300,
  annotationTag: 30,
  annotationRole: 40,
  annotationLabel: 120,
  annotationSelector: 500,
  attachments: 5,
  drafts: 30,
  csatComment: 500,
} as const;

/** The element a page note points at: its tag, ARIA role and a safe label (never row or message text). */
export interface SupportElement { tag: string; role: string | null; label: string | null }
export interface SupportRect { x: number; y: number; width: number; height: number }
export interface SupportViewport { width: number; height: number }

/**
 * A page annotation as attached to a message (plan §6.2): where, which element, what the member
 * wrote, the element's box and the window size, and the screenshot (a support attachment) if any,
 * plus the optional location fields (where on the page, which files, page state, recent errors, the
 * member's structured report).
 */
export interface SupportAnnotation extends AnnotationDetails {
  id: string;
  path: string;
  element: SupportElement;
  note: string;
  selector: string;
  rect: SupportRect | null;
  viewport: SupportViewport | null;
  screenshot_id: string | null;
  captured_at: string;
  /**
   * The Quality Hub test case of a bug note (support-link/v1, additive). Set only by chat's server after
   * its own check (test-case.ts); never read from a browser annotation or draft (not in DETAIL_KEYS).
   */
  test_case?: { id: string; title: string; module: { id: string; title: string } };
}

export type SupportStatus = 'bot' | 'open' | 'resolved';
export type SupportAuthor = 'member' | 'khaga' | 'staff' | 'system';
export type SupportTopic = 'question' | 'broken' | 'billing' | 'idea';
export const SUPPORT_TOPICS: readonly SupportTopic[] = ['question', 'broken', 'billing', 'idea'];
export type SupportTicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'solved' | 'closed';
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

/** An app path: never a full URL, a protocol-relative path or a query string (it may carry ids or tokens). */
export function cleanPath(v: unknown): string | null {
  const path = cleanText(v, SUPPORT_LIMITS.annotationPath);
  if (!path || !path.startsWith('/') || path.startsWith('//') || /[?#\s\\]/.test(path)) return null;
  return path;
}

const finite = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** { tag, role, label } of an element, or null. Tag and role are plain identifiers; label is one short line. */
export function parseElement(v: unknown): SupportElement | null {
  const e = plain(v, ['tag', 'role', 'label']);
  if (!e || typeof e.tag !== 'string' || !/^[a-z][a-z0-9-]{0,29}$/.test(e.tag)) return null;
  const role = e.role === undefined || e.role === null ? null : typeof e.role === 'string' && /^[a-z][a-z-]{0,39}$/.test(e.role) ? e.role : undefined;
  const label = e.label === undefined || e.label === null ? null : cleanText(e.label, SUPPORT_LIMITS.annotationLabel) ?? undefined;
  if (role === undefined || label === undefined || (label && label.includes('\n'))) return null;
  return { tag: e.tag, role, label };
}

/** { x, y, width, height } in CSS pixels, or null. */
export function parseRect(v: unknown): SupportRect | null | undefined {
  if (v === undefined || v === null) return null;
  const r = plain(v, ['x', 'y', 'width', 'height']);
  if (!r || !finite(r.x, -100_000, 100_000) || !finite(r.y, -100_000, 1_000_000) || !finite(r.width, 0, 100_000) || !finite(r.height, 0, 1_000_000)) return undefined;
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

/** { width, height } of the window, or null. */
export function parseViewport(v: unknown): SupportViewport | null | undefined {
  if (v === undefined || v === null) return null;
  const w = plain(v, ['width', 'height']);
  if (!w || !finite(w.width, 1, 20_000) || !finite(w.height, 1, 20_000)) return undefined;
  return { width: Math.round(w.width), height: Math.round(w.height) };
}

const optionalId = (v: unknown): string | null | undefined =>
  v === undefined || v === null ? null : isSupportId(v) ? v.toLowerCase() : undefined;

/** One annotation, or null when a field is missing, too long, of the wrong shape or the path is not an app path. */
export function parseAnnotation(v: unknown): SupportAnnotation | null {
  const a = plain(v, ['id', 'path', 'element', 'note', 'selector', 'rect', 'viewport', 'screenshot_id', 'captured_at', ...DETAIL_KEYS]);
  if (!a || !isSupportId(a.id)) return null;
  const path = cleanPath(a.path);
  const element = parseElement(a.element);
  const note = cleanText(a.note, SUPPORT_LIMITS.annotationNote);
  const selector = cleanText(a.selector, SUPPORT_LIMITS.annotationSelector);
  const rect = parseRect(a.rect);
  const viewport = parseViewport(a.viewport);
  const screenshot = optionalId(a.screenshot_id);
  const captured = typeof a.captured_at === 'string' && a.captured_at.length <= 40 ? new Date(a.captured_at) : null;
  if (!path || !element || !note || !selector || selector.includes('\n') || rect === undefined || viewport === undefined
    || screenshot === undefined || !captured || Number.isNaN(captured.getTime())) return null;
  return {
    id: a.id.toLowerCase(), path, element, note, selector, rect, viewport, screenshot_id: screenshot, captured_at: captured.toISOString(),
    ...cleanDetails(a),
  };
}

/** Annotations of a body: absent -> null; any invalid entry or more than the limit -> undefined (refuse). */
export function parseAnnotations(v: unknown): SupportAnnotation[] | null | undefined {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > SUPPORT_LIMITS.annotations) return undefined;
  if (v.length === 0) return null;
  const list = v.map(parseAnnotation);
  return list.every((a): a is SupportAnnotation => !!a) ? list : undefined;
}

/** A list of distinct support ids of at most `max`: absent -> []; anything else invalid -> undefined. */
export function parseIdList(v: unknown, max: number): string[] | undefined {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max || !v.every(isSupportId)) return undefined;
  const ids = v.map((id) => (id as string).toLowerCase());
  return new Set(ids).size === ids.length ? ids : undefined;
}

export interface MemberMessageInput {
  message: string;
  annotations: SupportAnnotation[] | null;
  /** Draft files (support_attachments, kind 'file') the message takes, at most 5. */
  attachmentIds: string[];
  /** Saved page notes (support_drafts) the message takes; they become annotations and are deleted. */
  draftIds: string[];
  /** The browser's id for this send, so a retried request lands once. */
  clientRef: string | null;
  /** A first message that goes straight to the Bodhinox team (page notes sent as a ticket); null otherwise. */
  handoff: { topic: SupportTopic; page: HandoffPage } | null;
  /**
   * A Quality Hub test case id for the bug notes among draftIds (internal testing workspaces only). The
   * server checks it before anything is stored and stamps the verified test case itself.
   */
  testCaseId: string | null;
}

/**
 * { message, annotations?, attachmentIds?, draftIds?, clientRef? } or null. With allowHandoff (a thread's
 * first message only) the body may also carry handoff { topic, page? { path?, viewport? } }. With
 * allowTestCase (the workspace is on SUPPORT_TEST_CASE_ACCOUNTS) it may carry testCaseId; without it the
 * key is unknown and the body is refused, like any other unknown key.
 */
export function parseMemberMessage(body: unknown, opts: { allowHandoff?: boolean; allowTestCase?: boolean } = {}): MemberMessageInput | null {
  const keys = ['message', 'annotations', 'attachmentIds', 'draftIds', 'clientRef'];
  if (opts.allowHandoff) keys.push('handoff');
  if (opts.allowTestCase) keys.push('testCaseId');
  const b = plain(body, keys);
  if (!b) return null;
  let testCaseId: string | null = null;
  if (b.testCaseId !== undefined && b.testCaseId !== null) {
    if (typeof b.testCaseId !== 'string' || !TEST_CASE_ID.test(b.testCaseId)) return null;
    testCaseId = b.testCaseId;
  }
  const handoff = parseHandoff(b.handoff);
  if (handoff === undefined) return null;
  const message = cleanText(b.message, SUPPORT_LIMITS.message);
  const annotations = parseAnnotations(b.annotations);
  const attachmentIds = parseIdList(b.attachmentIds, SUPPORT_LIMITS.attachments);
  const draftIds = parseIdList(b.draftIds, SUPPORT_LIMITS.drafts);
  if (!message || annotations === undefined || !attachmentIds || !draftIds) return null;
  if ((annotations?.length ?? 0) + draftIds.length > SUPPORT_LIMITS.annotations) return null;
  if (b.clientRef !== undefined && b.clientRef !== null && !isSupportId(b.clientRef)) return null;
  // A test case goes on saved bug notes only.
  if (testCaseId && !draftIds.length) return null;
  return {
    message, annotations, attachmentIds, draftIds, clientRef: (b.clientRef as string | undefined)?.toLowerCase() ?? null, handoff, testCaseId,
  };
}

/** Absent or null -> null; { topic, page? } with a known topic -> the hand-off; anything else -> undefined (refuse). */
function parseHandoff(v: unknown): { topic: SupportTopic; page: HandoffPage } | null | undefined {
  if (v === undefined || v === null) return null;
  const h = plain(v, ['topic', 'page']);
  if (!h || !(SUPPORT_TOPICS as readonly unknown[]).includes(h.topic)) return undefined;
  const page = parseHandoffPage(h.page);
  return page ? { topic: h.topic as SupportTopic, page } : undefined;
}

/** Where the member was when they asked for a person: the page path and window size (support-link/v1 context). */
export interface HandoffPage { path: string | null; viewport: string | null }
export type MemberAction =
  | { action: 'seen' } | { action: 'resolve' } | { action: 'handoff'; topic: SupportTopic | null; page: HandoffPage };
/** { action: 'seen' | 'resolve' } or { action: 'handoff', topic?, page? { path?, viewport? } } or null. */
export function parseMemberAction(body: unknown): MemberAction | null {
  const b = plain(body, ['action', 'topic', 'page']);
  if (!b) return null;
  if (b.action === 'handoff') {
    const page = parseHandoffPage(b.page);
    if (!page) return null;
    if (b.topic === undefined || b.topic === null) return { action: 'handoff', topic: null, page };
    return (SUPPORT_TOPICS as readonly unknown[]).includes(b.topic) ? { action: 'handoff', topic: b.topic as SupportTopic, page } : null;
  }
  if (b.topic !== undefined || b.page !== undefined) return null;
  return b.action === 'seen' || b.action === 'resolve' ? { action: b.action } : null;
}

/** Absent -> empty page; { path?, viewport? }: a path without query or hash, "WxH"; anything else -> null. */
function parseHandoffPage(v: unknown): HandoffPage | null {
  if (v === undefined || v === null) return { path: null, viewport: null };
  const b = plain(v, ['path', 'viewport']);
  if (!b) return null;
  let path: string | null = null;
  if (b.path !== undefined && b.path !== null) {
    if (typeof b.path !== 'string' || b.path.length > 2000) return null;
    const p = b.path.split(/[?#]/)[0];
    path = p.startsWith('/') && p.length <= SUPPORT_LIMITS.annotationPath ? p : null;
  }
  const viewport = typeof b.viewport === 'string' && /^\d{2,5}x\d{2,5}$/.test(b.viewport) ? b.viewport : null;
  return { path, viewport };
}

export interface CsatInput { rating: 'good' | 'bad'; comment: string | null }
/** { rating: 'good' | 'bad', comment? (1..500) } or null. */
export function parseCsat(body: unknown): CsatInput | null {
  const b = plain(body, ['rating', 'comment']);
  if (!b || (b.rating !== 'good' && b.rating !== 'bad')) return null;
  if (b.comment === undefined || b.comment === null || (typeof b.comment === 'string' && !b.comment.trim())) return { rating: b.rating, comment: null };
  const comment = cleanText(b.comment, SUPPORT_LIMITS.csatComment);
  return comment ? { rating: b.rating, comment } : null;
}

export interface DraftInput {
  path: string; selector: string; element: SupportElement; note: string;
  rect: SupportRect | null; viewport: SupportViewport | null; screenshotId: string | null;
  /** The cleaned location fields; {} when the note has none. */
  details: AnnotationDetails;
}
/** A new page note: { path, selector, element, note, rect?, viewport?, screenshotId?, location fields? } or null. */
export function parseDraft(body: unknown): DraftInput | null {
  const b = plain(body, ['path', 'selector', 'element', 'note', 'rect', 'viewport', 'screenshotId', ...DETAIL_KEYS]);
  if (!b) return null;
  const path = cleanPath(b.path);
  const selector = cleanText(b.selector, SUPPORT_LIMITS.annotationSelector);
  const element = parseElement(b.element);
  const note = cleanText(b.note, SUPPORT_LIMITS.annotationNote);
  const rect = parseRect(b.rect);
  const viewport = parseViewport(b.viewport);
  const screenshotId = optionalId(b.screenshotId);
  if (!path || !selector || selector.includes('\n') || !element || !note || rect === undefined || viewport === undefined || screenshotId === undefined) return null;
  return { path, selector, element, note, rect, viewport, screenshotId, details: cleanDetails(b) };
}

/** A page note edit: { note } or null. */
export function parseDraftUpdate(body: unknown): { note: string } | null {
  const b = plain(body, ['note']);
  const note = b ? cleanText(b.note, SUPPORT_LIMITS.annotationNote) : null;
  return note ? { note } : null;
}

/** A conversation subject from its first message: the first line, at most SUPPORT_LIMITS.subject characters. */
export function subjectOf(message: string): string {
  const line = message.split('\n').map((l) => l.trim()).find(Boolean) ?? message.trim();
  return line.length > SUPPORT_LIMITS.subject ? `${line.slice(0, SUPPORT_LIMITS.subject - 1).trimEnd()}…` : line;
}

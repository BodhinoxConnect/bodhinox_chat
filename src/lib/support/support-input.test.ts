// Khaga Support request bodies: every field bounded, unknown fields refused, and annotations carry
// an app path (never a full URL or a query string), an element's tag/role/safe label, a note, a CSS
// path, its box and window size and an optional screenshot id (plan §6.2).
import { describe, expect, it } from 'vitest';
import {
  parseAnnotation, parseAnnotations, parseCsat, parseDraft, parseDraftUpdate, parseElement, parseMemberAction, parseMemberMessage,
  subjectOf, SUPPORT_LIMITS,
} from './support-input';
import { fitAnnotations } from './annotation-location';

const NOTE_ID = '3f0c2a1e-7b4d-4c5a-9e8f-1a2b3c4d5e6f';
const SHOT = '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d';
const note = {
  id: NOTE_ID, path: '/inbox', element: { tag: 'button', role: 'button', label: 'Send' }, note: 'Nothing happens',
  selector: 'main > button:nth-of-type(2)', rect: { x: 10.4, y: 20, width: 80, height: 32 }, viewport: { width: 1440, height: 900 },
  screenshot_id: null, captured_at: '2026-12-07T10:00:00.000Z',
};
const REF = '0b6f6a2e-3c1d-4f5a-9b7c-2d8e1f0a4b6c';

describe('test case id (internal testing workspaces only)', () => {
  const body = { message: 'Bug', draftIds: [REF], testCaseId: 'CON-PPL-01' };
  it('is an unknown key, so the body is refused, without allowTestCase (every other workspace)', () => {
    expect(parseMemberMessage(body)).toBeNull();
    expect(parseMemberMessage(body, { allowHandoff: true })).toBeNull();
    expect(parseMemberMessage({ ...body, testCaseId: null })).toBeNull();
  });
  it('is accepted with allowTestCase when it matches the pattern', () => {
    expect(parseMemberMessage(body, { allowTestCase: true })).toMatchObject({ testCaseId: 'CON-PPL-01', draftIds: [REF] });
    expect(parseMemberMessage({ message: 'Bug' }, { allowTestCase: true })).toMatchObject({ testCaseId: null });
    for (const bad of ['con-ppl-01', 'CON-PPL-1', 'X', 42, { id: 'CON-PPL-01' }, 'CON-PPL-01 ']) {
      expect(parseMemberMessage({ ...body, testCaseId: bad }, { allowTestCase: true }), String(bad)).toBeNull();
    }
  });
  it('needs saved notes to go on', () => {
    expect(parseMemberMessage({ message: 'Bug', testCaseId: 'CON-PPL-01' }, { allowTestCase: true })).toBeNull();
  });
  it('is never read from an annotation or a draft the browser sends', () => {
    expect(parseAnnotation({ ...note, test_case: { id: 'CON-PPL-01' } })).toBeNull();
    expect(parseMemberMessage({ message: 'Bug', annotations: [{ ...note, test_case: { id: 'CON-PPL-01' } }] }, { allowTestCase: true })).toBeNull();
    expect(parseDraft({ path: '/inbox', selector: 'main', element: { tag: 'main' }, note: 'Here', test_case: { id: 'CON-PPL-01' } })).toBeNull();
  });
});

describe('member messages', () => {
  it('takes a hand-off on a first message only', () => {
    const allow = { allowHandoff: true };
    expect(parseMemberMessage({ message: 'Hi', handoff: { topic: 'broken' } }, allow))
      .toMatchObject({ handoff: { topic: 'broken', page: { path: null, viewport: null } } });
    expect(parseMemberMessage({ message: 'Hi', handoff: { topic: 'idea', page: { path: '/contacts?id=7#row', viewport: '1440x900' } } }, allow))
      .toMatchObject({ handoff: { topic: 'idea', page: { path: '/contacts', viewport: '1440x900' } } });
    expect(parseMemberMessage({ message: 'Hi', handoff: null }, allow)).toMatchObject({ handoff: null });
    expect(parseMemberMessage({ message: 'Hi' }, allow)).toMatchObject({ handoff: null });
    for (const handoff of [{ topic: 'refund' }, {}, { page: { path: '/inbox' } }, { topic: 'broken', extra: 1 }, 'broken', ['broken'], 1,
      { topic: 'broken', page: 'x' }, { topic: 'broken', page: { path: '/x', other: 1 } }]) {
      expect(parseMemberMessage({ message: 'Hi', handoff }, allow), JSON.stringify(handoff)).toBeNull();
    }
    // The next-message route never passes allowHandoff: there it is an unknown key.
    expect(parseMemberMessage({ message: 'Hi', handoff: { topic: 'broken' } })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', handoff: null })).toBeNull();
  });

  it('accepts a message with annotations, files, drafts and a client ref', () => {
    expect(parseMemberMessage({ message: '  Help\r\n\r\n\r\nplease  ', annotations: [note], attachmentIds: [SHOT.toUpperCase()],
      draftIds: [REF], clientRef: REF.toUpperCase() }))
      .toEqual({ message: 'Help\n\nplease', annotations: [{ ...note, rect: { x: 10, y: 20, width: 80, height: 32 } }],
        attachmentIds: [SHOT], draftIds: [REF], clientRef: REF, handoff: null, testCaseId: null });
    expect(parseMemberMessage({ message: 'Hi' })).toEqual({ message: 'Hi', annotations: null, attachmentIds: [], draftIds: [], clientRef: null, handoff: null, testCaseId: null });
    expect(parseMemberMessage({ message: 'Hi', annotations: [] })).toMatchObject({ annotations: null });
  });

  it('refuses empty, overlong, odd or extra fields', () => {
    expect(parseMemberMessage({ message: '   ' })).toBeNull();
    expect(parseMemberMessage({ message: 'x'.repeat(SUPPORT_LIMITS.message + 1) })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', role: 'staff' })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', clientRef: 'not-a-uuid' })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', annotations: 'x' })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', attachmentIds: ['x'] })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', attachmentIds: [REF, REF] })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', attachmentIds: Array.from({ length: 6 }, (_, i) => REF.replace(/.$/, String(i))) })).toBeNull();
    expect(parseMemberMessage([])).toBeNull();
    expect(parseMemberMessage(null)).toBeNull();
  });

  it('refuses a whole message when one annotation is invalid or there are too many, drafts included', () => {
    expect(parseMemberMessage({ message: 'Hi', annotations: [note, { ...note, note: '' }] })).toBeNull();
    expect(parseAnnotations(Array.from({ length: SUPPORT_LIMITS.annotations + 1 }, () => note))).toBeUndefined();
    expect(parseAnnotations(Array.from({ length: SUPPORT_LIMITS.annotations }, () => note))).toHaveLength(SUPPORT_LIMITS.annotations);
    const drafts = Array.from({ length: 2 }, (_, i) => REF.replace(/.$/, String(i)));
    expect(parseMemberMessage({ message: 'Hi', annotations: Array.from({ length: SUPPORT_LIMITS.annotations - 1 }, () => note), draftIds: drafts })).toBeNull();
  });
});

describe('annotations', () => {
  it('keeps app paths only: no full URL, protocol-relative path or query string', () => {
    expect(parseAnnotation({ ...note, path: 'https://evil.example/x' })).toBeNull();
    expect(parseAnnotation({ ...note, path: '//evil.example/x' })).toBeNull();
    expect(parseAnnotation({ ...note, path: '/inbox?contact=42' })).toBeNull();
    expect(parseAnnotation({ ...note, path: '/inbox#c' })).toBeNull();
    expect(parseAnnotation({ ...note, path: '/flows/abc/edit' })).toMatchObject({ path: '/flows/abc/edit' });
  });

  it('bounds every field and refuses unknown ones', () => {
    expect(parseAnnotation({ ...note, element: { tag: 'button', label: 'x'.repeat(SUPPORT_LIMITS.annotationLabel + 1) } })).toBeNull();
    expect(parseAnnotation({ ...note, selector: 'x'.repeat(SUPPORT_LIMITS.annotationSelector + 1) })).toBeNull();
    expect(parseAnnotation({ ...note, note: 'x'.repeat(SUPPORT_LIMITS.annotationNote + 1) })).toBeNull();
    expect(parseAnnotation({ ...note, element: { tag: 'button', label: 'a\nb' } })).toBeNull();
    expect(parseAnnotation({ ...note, html: '<b>page text</b>' })).toBeNull();
    expect(parseAnnotation({ ...note, id: 'x' })).toBeNull();
    expect(parseAnnotation({ ...note, captured_at: 'yesterday' })).toBeNull();
    expect(parseAnnotation({ ...note, rect: { x: 1, y: 2, width: Number.NaN, height: 1 } })).toBeNull();
    expect(parseAnnotation({ ...note, viewport: { width: 0, height: 1 } })).toBeNull();
    expect(parseAnnotation({ ...note, screenshot_id: 'shot' })).toBeNull();
    expect(parseAnnotation({ ...note, screenshot_id: SHOT, rect: null, viewport: null })).toMatchObject({ screenshot_id: SHOT, rect: null });
  });

  it('takes an element as tag, role and one short label only', () => {
    expect(parseElement({ tag: 'a', role: null, label: null })).toEqual({ tag: 'a', role: null, label: null });
    expect(parseElement({ tag: 'BUTTON' })).toBeNull();
    expect(parseElement({ tag: 'button', role: 'row header' })).toBeNull();
    expect(parseElement({ tag: 'button', text: 'Customer name' })).toBeNull();
    expect(parseElement('button')).toBeNull();
  });
});

describe('actions, ratings, drafts and subjects', () => {
  it('parses member actions, a hand-off topic included', () => {
    const noPage = { path: null, viewport: null };
    expect(parseMemberAction({ action: 'handoff' })).toEqual({ action: 'handoff', topic: null, page: noPage });
    expect(parseMemberAction({ action: 'handoff', topic: 'billing' })).toEqual({ action: 'handoff', topic: 'billing', page: noPage });
    // The page path keeps no query or hash (they may hold customer data); a bad viewport is dropped.
    expect(parseMemberAction({ action: 'handoff', page: { path: '/inbox?c=1#x', viewport: '1440x900' } }))
      .toEqual({ action: 'handoff', topic: null, page: { path: '/inbox', viewport: '1440x900' } });
    expect(parseMemberAction({ action: 'handoff', page: { path: 'https://evil.test/x', viewport: '<b>' } }))
      .toEqual({ action: 'handoff', topic: null, page: noPage });
    expect(parseMemberAction({ action: 'handoff', page: { path: '/x', ua: 'raw' } })).toBeNull();
    expect(parseMemberAction({ action: 'seen', page: {} })).toBeNull();
    expect(parseMemberAction({ action: 'handoff', topic: 'refund' })).toBeNull();
    expect(parseMemberAction({ action: 'seen' })).toEqual({ action: 'seen' });
    expect(parseMemberAction({ action: 'resolve' })).toEqual({ action: 'resolve' });
    expect(parseMemberAction({ action: 'resolve', topic: 'idea' })).toBeNull();
    expect(parseMemberAction({ action: 'reply' })).toBeNull();
    expect(parseMemberAction({ action: 'seen', extra: 1 })).toBeNull();
  });

  it('parses a Good/Bad rating with an optional short comment', () => {
    expect(parseCsat({ rating: 'good' })).toEqual({ rating: 'good', comment: null });
    expect(parseCsat({ rating: 'bad', comment: '  Slow  ' })).toEqual({ rating: 'bad', comment: 'Slow' });
    expect(parseCsat({ rating: 'bad', comment: '   ' })).toEqual({ rating: 'bad', comment: null });
    expect(parseCsat({ rating: 'great' })).toBeNull();
    expect(parseCsat({ rating: 'good', comment: 'x'.repeat(SUPPORT_LIMITS.csatComment + 1) })).toBeNull();
    expect(parseCsat({ rating: 'good', stars: 5 })).toBeNull();
  });

  it('parses a page note draft and its edit', () => {
    const draft = { path: '/inbox', selector: 'main', element: { tag: 'main' }, note: 'Here', screenshotId: SHOT };
    expect(parseDraft(draft)).toEqual({ path: '/inbox', selector: 'main', element: { tag: 'main', role: null, label: null }, note: 'Here',
      rect: null, viewport: null, screenshotId: SHOT, details: {} });
    expect(parseDraft({ ...draft, path: '/inbox?c=1' })).toBeNull();
    expect(parseDraft({ ...draft, userId: REF })).toBeNull();
    expect(parseDraftUpdate({ note: ' New ' })).toEqual({ note: 'New' });
    expect(parseDraftUpdate({ note: '' })).toBeNull();
  });

  it('takes the subject from the first non-empty line, shortened', () => {
    expect(subjectOf('\n  How do I add a teammate?\nThanks')).toBe('How do I add a teammate?');
    const long = subjectOf('x'.repeat(200));
    expect(long).toHaveLength(SUPPORT_LIMITS.subject);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('annotation location fields', () => {
  const where = {
    location: { area: 'contacts.table', crumbs: ['Bodhinox Connect', 'Contacts', 'People', 'Contacts table', 'table'],
      files: ['src/app/(dashboard)/contacts/page.tsx'], route: '/contacts', query: { view: 'all' }, tab: null, dialog: null },
    locator: { testid: null, areaPath: null, role: null, name: null },
    page: { build: null, theme: 'light', locale: 'en', device: 'desktop', role: 'owner' },
    errors: [{ type: 'network', at: '2026-12-07T10:00:00.000Z', method: 'GET', route: '/api/contacts', status: 503 }],
    report: { kind: 'question', did: null, expected: null, happened: 'Empty' },
  };

  it('keeps an old note without them valid', () => {
    expect(parseAnnotation(note)).toEqual({ ...note, rect: { x: 10, y: 20, width: 80, height: 32 } });
  });

  it('carries cleaned fields on annotations and drafts, dropping unknown keys and bad values', () => {
    const a = parseAnnotation({ ...note, ...where, report: { ...where.report, did: 'me@example.com', mood: 'x' } })!;
    expect(a.location).toMatchObject({ area: 'contacts.table', route: '/contacts', query: { view: 'all' } });
    expect(a.locator).toBeUndefined();
    expect(a.errors).toEqual(where.errors);
    expect(a.report).toEqual({ kind: 'question', did: null, expected: null, happened: 'Empty' });
    const d = parseDraft({ path: '/contacts', selector: 'main', element: { tag: 'main' }, note: 'Here', ...where })!;
    expect(d.details).toMatchObject({ location: { area: 'contacts.table' }, page: { device: 'desktop' }, report: { kind: 'question' } });
  });

  it('still refuses unknown top-level keys', () => {
    expect(parseAnnotation({ ...note, extra: 1 })).toBeNull();
    expect(parseDraft({ path: '/contacts', selector: 'main', element: { tag: 'main' }, note: 'Here', extra: 1 })).toBeNull();
  });

  it('fits 20 notes with full location fields in the 96,000-byte check', () => {
    const big = { ...note, note: 'x'.repeat(SUPPORT_LIMITS.annotationNote), ...where,
      errors: Array.from({ length: 10 }, () => where.errors[0]), report: { kind: 'bug', did: 'd'.repeat(500), expected: 'e'.repeat(500), happened: 'h'.repeat(500) } };
    const list = parseAnnotations(Array.from({ length: 20 }, () => big))!;
    // Even at every limit (ASCII), 20 notes keep all their fields within the budget.
    expect(new TextEncoder().encode(JSON.stringify(list)).length).toBeLessThanOrEqual(90_000);
    expect(fitAnnotations(list)).toBe(list);
    // Wider characters can go over: location fields are dropped (errors first), never the notes.
    const wide = parseAnnotations(Array.from({ length: 20 }, () => ({ ...big, note: 'é'.repeat(SUPPORT_LIMITS.annotationNote) })))!;
    const fitted = fitAnnotations(wide)!;
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(90_000);
    expect(fitted.every((a) => a.note.length === SUPPORT_LIMITS.annotationNote && !a.errors)).toBe(true);
  });
});


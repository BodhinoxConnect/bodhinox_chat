// Khaga Support request bodies: every field bounded, unknown fields refused, and annotations carry
// an app path (never a full URL or a query string), a control name, a note and a CSS path only.
import { describe, expect, it } from 'vitest';
import {
  isInboxFilter, parseAnnotation, parseAnnotations, parseMemberAction, parseMemberMessage, parseStaffReply, parseStaffStatus,
  subjectOf, SUPPORT_LIMITS,
} from './support-input';

const note = { path: '/inbox', element: 'button “Send”', note: 'Nothing happens', selector: 'main > button:nth-of-type(2)' };
const REF = '0b6f6a2e-3c1d-4f5a-9b7c-2d8e1f0a4b6c';

describe('member messages', () => {
  it('accepts a message with annotations and a client ref', () => {
    expect(parseMemberMessage({ message: '  Help\r\n\r\n\r\nplease  ', annotations: [{ ...note, id: 'x', createdAt: 'y' }], clientRef: REF.toUpperCase() }))
      .toEqual({ message: 'Help\n\nplease', annotations: [note], clientRef: REF });
    expect(parseMemberMessage({ message: 'Hi' })).toEqual({ message: 'Hi', annotations: null, clientRef: null });
    expect(parseMemberMessage({ message: 'Hi', annotations: [] })).toMatchObject({ annotations: null });
  });

  it('refuses empty, overlong, odd or extra fields', () => {
    expect(parseMemberMessage({ message: '   ' })).toBeNull();
    expect(parseMemberMessage({ message: 'x'.repeat(SUPPORT_LIMITS.message + 1) })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', role: 'staff' })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', clientRef: 'not-a-uuid' })).toBeNull();
    expect(parseMemberMessage({ message: 'Hi', annotations: 'x' })).toBeNull();
    expect(parseMemberMessage([])).toBeNull();
    expect(parseMemberMessage(null)).toBeNull();
  });

  it('refuses a whole message when one annotation is invalid or there are too many', () => {
    expect(parseMemberMessage({ message: 'Hi', annotations: [note, { ...note, note: '' }] })).toBeNull();
    expect(parseAnnotations(Array.from({ length: SUPPORT_LIMITS.annotations + 1 }, () => note))).toBeUndefined();
    expect(parseAnnotations(Array.from({ length: SUPPORT_LIMITS.annotations }, () => note))).toHaveLength(SUPPORT_LIMITS.annotations);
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
    expect(parseAnnotation({ ...note, element: 'x'.repeat(SUPPORT_LIMITS.annotationElement + 1) })).toBeNull();
    expect(parseAnnotation({ ...note, selector: 'x'.repeat(SUPPORT_LIMITS.annotationSelector + 1) })).toBeNull();
    expect(parseAnnotation({ ...note, note: 'x'.repeat(SUPPORT_LIMITS.annotationNote + 1) })).toBeNull();
    expect(parseAnnotation({ ...note, element: 'a\nb' })).toBeNull();
    expect(parseAnnotation({ ...note, html: '<b>page text</b>' })).toBeNull();
  });
});

describe('actions, subjects and staff bodies', () => {
  it('parses member actions', () => {
    expect(parseMemberAction({ action: 'handoff' })).toBe('handoff');
    expect(parseMemberAction({ action: 'seen' })).toBe('seen');
    expect(parseMemberAction({ action: 'resolve' })).toBe('resolve');
    expect(parseMemberAction({ action: 'reply' })).toBeNull();
    expect(parseMemberAction({ action: 'seen', extra: 1 })).toBeNull();
  });

  it('takes the subject from the first non-empty line, shortened', () => {
    expect(subjectOf('\n  How do I add a teammate?\nThanks')).toBe('How do I add a teammate?');
    const long = subjectOf('x'.repeat(200));
    expect(long).toHaveLength(SUPPORT_LIMITS.subject);
    expect(long.endsWith('…')).toBe(true);
  });

  it('parses staff replies and statuses', () => {
    expect(parseStaffReply({ message: ' Done. ' })).toBe('Done.');
    expect(parseStaffReply({ message: 'x'.repeat(SUPPORT_LIMITS.staffMessage + 1) })).toBeNull();
    expect(parseStaffReply({ message: 'Hi', accountId: 'x' })).toBeNull();
    expect(parseStaffStatus({ status: 'resolved' })).toBe('resolved');
    expect(parseStaffStatus({ status: 'bot' })).toBeNull();
    expect(isInboxFilter('waiting')).toBe(true);
    expect(isInboxFilter('deleted')).toBe(false);
  });
});

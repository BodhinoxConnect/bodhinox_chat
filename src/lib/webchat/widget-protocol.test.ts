// v1.2-w4: the loader <-> frame postMessage protocol is strict on both sides.
import { describe, expect, it } from 'vitest';
import { parseFrameMessage, parseParentMessage, protocolMessage } from './widget-protocol';

const utm = { source: 'g', medium: null, campaign: 'c', term: null, content: null };
const init = { source: 'bodhinox-chat', v: 1, type: 'init', path: '/pricing', utm, referrer: 'https://google.com', mobile: false };

describe('parseFrameMessage', () => {
  it.each([
    [{ type: 'ready' }],
    [{ type: 'close' }],
    [{ type: 'unavailable' }],
    [{ type: 'unread', count: 0 }],
    [{ type: 'unread', count: 99 }],
    [{ type: 'has_chat', value: true }],
  ])('accepts %j', (body) => {
    expect(parseFrameMessage(protocolMessage(body))).toEqual(protocolMessage(body));
  });

  it.each([
    ['wrong source', { source: 'other', v: 1, type: 'ready' }],
    ['wrong version', { source: 'bodhinox-chat', v: 2, type: 'ready' }],
    ['unknown type', { source: 'bodhinox-chat', v: 1, type: 'navigate' }],
    ['count over 99', { source: 'bodhinox-chat', v: 1, type: 'unread', count: 100 }],
    ['negative count', { source: 'bodhinox-chat', v: 1, type: 'unread', count: -1 }],
    ['fractional count', { source: 'bodhinox-chat', v: 1, type: 'unread', count: 1.5 }],
    ['string count', { source: 'bodhinox-chat', v: 1, type: 'unread', count: '3' }],
    ['non-boolean value', { source: 'bodhinox-chat', v: 1, type: 'has_chat', value: 'yes' }],
  ])('rejects %s', (_label, data) => {
    expect(parseFrameMessage(data)).toBeNull();
  });

  it.each([null, undefined, 'ready', 42, [], ['bodhinox-chat']])('rejects the non-object %j', (data) => {
    expect(parseFrameMessage(data)).toBeNull();
  });

  it('drops extra fields and ignores prototype-polluted input', () => {
    expect(parseFrameMessage({ ...protocolMessage({ type: 'close' }), extra: 'x' })).toEqual(protocolMessage({ type: 'close' }));
    const polluted = Object.create({ source: 'bodhinox-chat', v: 1, type: 'ready' });
    expect(parseFrameMessage(polluted)).toBeNull();
    expect(parseFrameMessage(JSON.parse('{"__proto__":{"source":"bodhinox-chat","v":1,"type":"ready"}}'))).toBeNull();
  });
});

describe('parseParentMessage', () => {
  it('accepts init and visibility', () => {
    expect(parseParentMessage(init)).toEqual(init);
    expect(parseParentMessage({ source: 'bodhinox-chat', v: 1, type: 'visibility', open: true }))
      .toEqual({ source: 'bodhinox-chat', v: 1, type: 'visibility', open: true });
  });

  it('accepts a null referrer and missing utm values as null', () => {
    expect(parseParentMessage({ ...init, referrer: null, utm: {} })).toEqual({ ...init, referrer: null,
      utm: { source: null, medium: null, campaign: null, term: null, content: null } });
  });

  it.each([
    ['path over 2048', { ...init, path: `/${'a'.repeat(2048)}` }],
    ['relative path', { ...init, path: 'pricing' }],
    ['utm value over 200', { ...init, utm: { ...utm, source: 'x'.repeat(201) } }],
    ['utm value not a string', { ...init, utm: { ...utm, term: 5 } }],
    ['non-boolean mobile', { ...init, mobile: 'no' }],
    ['non-boolean open', { source: 'bodhinox-chat', v: 1, type: 'visibility', open: 1 }],
    ['frame type from parent', { source: 'bodhinox-chat', v: 1, type: 'ready' }],
    ['wrong version', { ...init, v: '1' }],
  ])('rejects %s', (_label, data) => {
    expect(parseParentMessage(data)).toBeNull();
  });

  it('never copies extra fields', () => {
    const parsed = parseParentMessage({ ...init, token: 'secret' }) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('token');
  });
});

it('[v1.2-w5] identify: bounded strings or null, extra fields dropped', () => {
  const identify = (over: Record<string, unknown>) => parseParentMessage({ source: 'bodhinox-chat', v: 1, type: 'identify', ...over });
  expect(identify({ name: 'Asha', email: null, user_id: 7 })).toEqual({ source: 'bodhinox-chat', v: 1, type: 'identify', name: 'Asha', email: null, phone: null });
  for (const bad of [{ name: 5 }, { name: 'x'.repeat(121) }, { email: 'x'.repeat(255) }, { phone: '1'.repeat(33) }, { phone: {} }]) expect(identify(bad)).toBeNull();
  expect(parseFrameMessage({ source: 'bodhinox-chat', v: 1, type: 'identify', name: 'A' })).toBeNull();
});

import { describe, expect, it } from 'vitest';
import { decodePostCursor, encodePostCursor, postTag } from './public-posts';
import { parsePostInput } from './shop-posts';

const uuid = '0f0e5b4e-6d33-4c2c-9b8a-8a1c5c1d2e3f';
const refusal = (body: unknown) => { try { parsePostInput(body); return null; } catch (error) { return (error as { detail?: { field?: string } }).detail?.field ?? null; } };

describe('parsePostInput', () => {
  it('cleans the fields and keeps the lines of the text', () => {
    const input = parsePostInput({ title: '  Neem   oil ', body: '**Hi**\r\n\r\n\r\n\r\n- one', tags: ['Care', 'care', ' ', 'Oil'], productIds: [uuid, uuid.toUpperCase()] });
    expect(input).toMatchObject({ title: 'Neem oil', body: '**Hi**\n\n- one', tags: ['Care', 'Oil'], productIds: [uuid], slug: null, publish: 'draft', publishAt: null, image: null });
  });

  it('names the field it refuses', () => {
    expect(refusal({})).toBe('title');
    expect(refusal({ title: 'x'.repeat(161) })).toBe('title');
    expect(refusal({ title: 'a', slug: 'Has Space' })).toBe('slug');
    expect(refusal({ title: 'a', slug: uuid })).toBe('slug');
    expect(refusal({ title: 'a', body: 'x'.repeat(30_001) })).toBe('body');
    expect(refusal({ title: 'a', image: 'http://example.test/a.png' })).toBe('image');
    expect(refusal({ title: 'a', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).toBe('tags');
    expect(refusal({ title: 'a', productIds: ['nope'] })).toBe('productIds');
    expect(refusal({ title: 'a', publish: 'later' })).toBe('publish');
    expect(refusal({ title: 'a', publish: 'at' })).toBe('publishAt');
    expect(refusal({ title: 'a', publish: 'at', publishAt: 'tomorrow' })).toBe('publishAt');
  });

  it('takes a planned moment as UTC', () => {
    expect(parsePostInput({ title: 'a', publish: 'at', publishAt: '2027-01-02T10:00:00+05:30' }).publishAt).toBe('2027-01-02T04:30:00.000Z');
  });
});

describe('blog address parts', () => {
  it('reads back only a cursor it made', () => {
    const cursor = { at: '2027-01-02T04:30:00.000Z', id: uuid };
    expect(decodePostCursor(encodePostCursor(cursor))).toEqual(cursor);
    for (const bad of [undefined, '', 'abc', 'x'.repeat(201), Buffer.from('["2027","x"]').toString('base64url')]) expect(decodePostCursor(bad)).toBeNull();
  });

  it('takes a tag only as one could be stored', () => {
    expect(postTag('  Hair   care ')).toBe('Hair care');
    expect(postTag(['a', 'b'])).toBeNull();
    expect(postTag('x'.repeat(41))).toBeNull();
    expect(postTag('')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { normalizeVisitorText, webchatChips } from './ingest';

describe('website chat visitor text', () => {
  it('refuses NUL, empty and over 4,000 UTF-16 units', () => {
    expect(normalizeVisitorText('a\u0000b')).toBeNull();
    expect(normalizeVisitorText('')).toBeNull();
    expect(normalizeVisitorText('   \n\t ')).toBeNull();
    expect(normalizeVisitorText('x'.repeat(4001))).toBeNull();
    expect(normalizeVisitorText('x'.repeat(4000))).toHaveLength(4000);
    expect(normalizeVisitorText(42)).toBeNull();
  });

  it('keeps newlines and tabs, strips other control characters, trims', () => {
    expect(normalizeVisitorText('  hello\n\tworld\u0007\u001b\u007f  ')).toBe('hello\n\tworld');
  });
});

describe('[v1.5-i] AI reply chips', () => {
  const stored = (chips: unknown, wc: unknown = { chips: true }) => ({ wc, chips });
  it('accepts only 1 to 4 strings of 1 to 40 characters marked as website chat chips', () => {
    expect(webchatChips(stored(['Yes', 'No']))).toEqual(['Yes', 'No']);
    expect(webchatChips(stored(['a', 'b', 'c', 'd']))).toHaveLength(4);
    expect(webchatChips(stored(['x'.repeat(40)]))).toEqual(['x'.repeat(40)]);
    expect(webchatChips(stored(['a', 'b', 'c', 'd', 'e']))).toBeNull();
    expect(webchatChips(stored(['x'.repeat(41)]))).toBeNull();
    expect(webchatChips(stored(['']))).toBeNull();
    expect(webchatChips(stored([]))).toBeNull();
    expect(webchatChips(stored(['ok', 3]))).toBeNull();
    expect(webchatChips(stored(['Yes'], { chips: 'true' }))).toBeNull();
    expect(webchatChips({ kind: 'buttons', buttons: [{ id: 'b1', title: 'Yes' }] })).toBeNull();
    expect(webchatChips(null)).toBeNull();
  });
});

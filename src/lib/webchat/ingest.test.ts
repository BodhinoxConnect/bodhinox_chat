import { describe, expect, it } from 'vitest';
import { normalizeVisitorText } from './ingest';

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

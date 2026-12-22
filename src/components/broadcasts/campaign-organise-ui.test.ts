import { describe, expect, it } from 'vitest';
import { LABEL_COLORS } from '@/types';
import { labelColor } from './campaign-organise-ui';

describe('labelColor', () => {
  it('is stable, ignores case and is always a palette colour', () => {
    for (const name of ['Diwali', 'VIP', 'दिवाली', '새해', 'x'.repeat(40), '']) {
      expect(LABEL_COLORS).toContain(labelColor(name));
      expect(labelColor(name)).toBe(labelColor(name));
      expect(labelColor(name.toUpperCase())).toBe(labelColor(name.toLowerCase()));
    }
  });

  it('does not give every name the same colour', () => {
    expect(new Set(['a', 'b', 'c', 'd', 'e'].map(labelColor)).size).toBeGreaterThan(1);
  });
});

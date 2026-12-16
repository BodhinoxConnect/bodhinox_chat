import { describe, expect, it } from 'vitest';
import { segmentFields } from './segment-builder-dialog';

describe('segment builder fields', () => {
  it('offer "Consent on record" only while the v1.1-i switch is on, and change nothing else', () => {
    expect(segmentFields(false)).not.toContain('consent');
    expect(segmentFields(true)).toContain('consent');
    expect(segmentFields(true).filter((f) => f !== 'consent')).toEqual(segmentFields(false));
  });
});

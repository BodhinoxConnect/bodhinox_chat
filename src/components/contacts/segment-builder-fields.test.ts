import { describe, expect, it } from 'vitest';
import { segmentFields } from './segment-builder-dialog';

describe('segment builder fields', () => {
  it('offer "Consent on record" only while the v1.1-i switch is on, and change nothing else', () => {
    expect(segmentFields(false)).not.toContain('consent');
    expect(segmentFields(true)).toContain('consent');
    expect(segmentFields(true).filter((f) => f !== 'consent')).toEqual(segmentFields(false));
  });
  it('offer "Chat link" only while the v1.3-j build switch is on, or for a segment that has it', () => {
    expect(segmentFields(true)).not.toContain('chat_link');
    expect(segmentFields(true, true).filter((f) => f !== 'chat_link')).toEqual(segmentFields(true));
    expect(segmentFields(true, true)).toContain('chat_link');
  });
});

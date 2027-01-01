// Contacts > Segments: a segment without a number says why.
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { uncountedReason } from './segments-tab';

describe('uncountedReason', () => {
  it('has a text for every card without a number, and none for a counted one', () => {
    expect(uncountedReason({ total: 0 })).toBeNull();
    expect(uncountedReason({ total: null })).toBe('broken');
    expect(uncountedReason({ total: null, unavailable: true })).toBe('notCounted');
    expect(uncountedReason({ total: null, unavailable: true, agents_only: true })).toBe('agentsOnly');
    expect(uncountedReason({ total: null, unavailable: true, all_chats_only: true })).toBe('allChatsOnly');
    expect(en.Contacts.redesign.segmentsTab).toMatchObject({ notCounted: expect.any(String), agentsOnly: expect.any(String), allChatsOnly: expect.any(String) });
  });
});

import { describe, expect, it } from 'vitest';
import { AI_CALL_CREDIT, callQuarters, creditsToQuarters, quartersToCredits } from './credits';

describe('AI credit classification', () => {
  it('charges a whole credit for text sent to a customer and a quarter for every helper action', () => {
    expect(AI_CALL_CREDIT).toEqual({
      auto_reply: 'reply',
      flow_reply: 'reply',
      instagram_comment_reply: 'reply',
      playground: 'reply',
      assistant_task: 'helper',
      draft: 'helper',
      goal_extraction: 'helper',
      intent_match: 'helper',
      writer: 'helper',
      transcription: 'helper',
    });
    expect(callQuarters('auto_reply')).toBe(4);
    expect(callQuarters('flow_reply')).toBe(4);
    expect(callQuarters('assistant_task')).toBe(1);
    expect(callQuarters('writer')).toBe(1);
  });
});

describe('quarter maths', () => {
  it('four helper actions cost one credit, and plan credits convert exactly', () => {
    expect(4 * callQuarters('draft')).toBe(callQuarters('auto_reply'));
    expect(creditsToQuarters(0)).toBe(0);
    expect(creditsToQuarters(1000)).toBe(4000);
    expect(Number.isSafeInteger(creditsToQuarters(20_000))).toBe(true);
  });

  it('shows whole credits with one decimal at most', () => {
    expect(quartersToCredits(0)).toBe(0);
    expect(quartersToCredits(1)).toBe(0.3);
    expect(quartersToCredits(2)).toBe(0.5);
    expect(quartersToCredits(4)).toBe(1);
    expect(quartersToCredits(9)).toBe(2.3);
    expect(quartersToCredits(4001)).toBe(1000.3);
    for (let q = 0; q < 400; q++) expect(String(quartersToCredits(q))).toMatch(/^\d+(\.\d)?$/);
  });
});

import { describe, expect, it } from 'vitest';
import { consentKeyword, normalizeConsentKeyword, OPT_OUT_BLOCKS, quickReplyOptOut, sendSuppression, type ConsentState, type SendKind } from './consent';

describe('consentKeyword', () => {
  it.each(['STOP', 'stop', ' Stop. ', 'Stop!', 'unsubscribe', 'opt out', 'STOP  ALL', 'Stop promotions', 'STOP_PROMOTIONS', 'opt-out'])('reads %j as an opt-out', (text) => {
    expect(consentKeyword(text)).toBe('opt_out');
  });
  it.each(['START', 'start', 'Subscribe', 'unstop', 'opt in'])('reads %j as an opt-in', (text) => {
    expect(consentKeyword(text)).toBe('opt_in');
  });
  it.each(['please stop calling', 'stopped', 'STOP ME', '', 'restart'])('ignores %j', (text) => {
    expect(consentKeyword(text)).toBeNull();
  });
});

describe("consentKeyword with a workspace's own words (Stage 5)", () => {
  const custom = { optOut: ['basta', 'no más', '그만'], optIn: ['volver', 'sim'] };
  it.each(['basta', ' BASTA ', 'No  más', '그만'])('reads %j as an opt-out', (text) => {
    expect(consentKeyword(text, custom)).toBe('opt_out');
  });
  it.each(['volver', 'SIM', ' Sim '])('reads %j as an opt-in', (text) => {
    expect(consentKeyword(text, custom)).toBe('opt_in');
  });
  it("keeps the built-in words alongside the workspace's own", () => {
    expect(consentKeyword('STOP', custom)).toBe('opt_out');
    expect(consentKeyword('start', custom)).toBe('opt_in');
  });
  it.each(['please basta', 'basta ya', 'bastante', 'volver!', ''])('matches exactly after trimming and case folding, so %j is ignored', (text) => {
    expect(consentKeyword(text, custom)).toBeNull();
  });
  it('lets an opt-out word win over an opt-in word, and leaves the built-in set alone without custom words', () => {
    expect(consentKeyword('start', { optOut: ['start'], optIn: [] })).toBe('opt_out');
    expect(consentKeyword('basta')).toBeNull();
    expect(consentKeyword('basta', null)).toBeNull();
  });
  it('normalizes stored words the way messages are compared', () => {
    expect(normalizeConsentKeyword('  No   MÁS ')).toBe('no más');
  });
});

describe('quickReplyOptOut', () => {
  it('opts out when the label or the payload of a template tap is an opt-out keyword', () => {
    expect(quickReplyOptOut('Stop promotions', 'PROMO_STOP_X')).toBe('opt_out');
    expect(quickReplyOptOut('No thanks', 'UNSUBSCRIBE')).toBe('opt_out');
    expect(quickReplyOptOut('Stop', null)).toBe('opt_out');
  });
  it('keeps Devanagari text whole: the Hindi library button and the typed words opt out', () => {
    expect(quickReplyOptOut('प्रमोशन बंद करें', null)).toBe('opt_out');
    expect(consentKeyword('  प्रमोशन  बंद करें. ')).toBe('opt_out');
    expect(consentKeyword('प्रमोशन')).toBeNull();
  });

  it('never opts in from a tap, and ignores ordinary buttons', () => {
    expect(quickReplyOptOut('Start', 'START')).toBeNull();
    expect(quickReplyOptOut('Track my order', 'TRACK')).toBeNull();
    expect(quickReplyOptOut(null, null)).toBeNull();
  });
});

describe('sendSuppression', () => {
  const at = '2026-11-01T00:00:00Z';
  const states: (ConsentState | null)[] = [null, { opted_out_at: null, blocked_at: null }, { opted_out_at: at }, { blocked_at: at }, { opted_out_at: at, blocked_at: at }];
  const kinds: SendKind[] = ['marketing', 'utility', 'automated', 'authentication'];

  it('by default is the old marketing rule, blocked first', () => {
    const old = (c: ConsentState | null) => (c?.blocked_at ? 'Contact is blocked' : c?.opted_out_at ? 'Contact opted out' : null);
    for (const state of states) {
      expect(sendSuppression(state)).toBe(old(state));
      for (const blocks of OPT_OUT_BLOCKS) expect(sendSuppression(state, 'marketing', blocks)).toBe(old(state));
    }
  });
  it.each([
    ['marketing', [null, null]], ['marketing_and_utility', ['Contact opted out', null]], ['all_automated', ['Contact opted out', 'Contact opted out']],
  ] as const)('%s stops utility templates and automated messages as chosen', (blocks, [utility, automated]) => {
    expect(sendSuppression({ opted_out_at: at }, 'utility', blocks)).toBe(utility);
    expect(sendSuppression({ opted_out_at: at }, 'automated', blocks)).toBe(automated);
  });
  it('never lets a stronger choice allow a send a weaker one refuses, and never refuses a one-time code', () => {
    for (const state of states) for (const kind of kinds) {
      const refused = OPT_OUT_BLOCKS.map((blocks) => sendSuppression(state, kind, blocks) !== null);
      expect(refused).toEqual([...refused].sort());
      if (kind === 'authentication') expect(refused).toEqual([false, false, false]);
    }
  });
});

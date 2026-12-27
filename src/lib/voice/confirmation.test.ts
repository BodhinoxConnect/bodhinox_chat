import { describe, expect, it } from 'vitest';
import { CONFIRMATION_GRACE_SECONDS, RECORD_DELAY_SECONDS, voiceConfirmation, voiceProvenSql } from './confirmation';

const NOW = new Date('2027-03-20T10:00:00Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const call = (change: object = {}) => ({ channel: 'pstn', direction: 'inbound', status: 'completed', answered_at: ago(3660), ended_at: ago(3600), provider_confirmed_at: null, ...change });

describe('voiceConfirmation', () => {
  it('needs no confirmation for a call that did not come by phone, whatever else is true', () => {
    expect(voiceConfirmation(call({ channel: 'web_test' }), NOW, null)).toBe('not_needed');
    expect(voiceConfirmation(call({ channel: 'whatsapp', ended_at: null }), NOW, ago(0))).toBe('not_needed');
  });

  it('is confirmed once Plivo confirmed it, also while it is live and when the records cannot be read', () => {
    expect(voiceConfirmation(call({ provider_confirmed_at: ago(10) }), NOW, null)).toBe('confirmed');
    expect(voiceConfirmation(call({ provider_confirmed_at: ago(10), ended_at: null }), NOW, null)).toBe('confirmed');
  });

  it('waits while the call is live', () => {
    expect(voiceConfirmation(call({ ended_at: null }), NOW, ago(0))).toBe('waiting');
  });

  it('waits for 15 minutes after the end, and not a second longer', () => {
    expect(CONFIRMATION_GRACE_SECONDS).toBe(900);
    expect(voiceConfirmation(call({ ended_at: ago(899) }), NOW, ago(0))).toBe('waiting');
    expect(voiceConfirmation(call({ ended_at: ago(900) }), NOW, ago(0))).toBe('not_confirmed');
  });

  it('cannot check while the records were never read', () => {
    expect(voiceConfirmation(call(), NOW, null)).toBe('cannot_check');
  });

  it('cannot check a call that ended after the time the records are complete to', () => {
    expect(voiceConfirmation(call({ ended_at: ago(3600) }), NOW, ago(3601))).toBe('cannot_check');
    expect(voiceConfirmation(call({ ended_at: ago(3600) }), NOW, ago(3600))).toBe('not_confirmed');
  });

  it('judges by how far the records were read, not by when Plivo last answered', () => {
    // A good run a second ago (last_ok_at) that is still working through a backlog: read_to is two hours old.
    const readTo = ago(7200), checkedTo = new Date(readTo.getTime() - RECORD_DELAY_SECONDS * 1000);
    expect(voiceConfirmation(call({ ended_at: ago(3600) }), NOW, checkedTo)).toBe('cannot_check');
  });

  it('is not confirmed only when the records are complete past the end and Plivo knows no such call', () => {
    expect(voiceConfirmation(call(), NOW, ago(60))).toBe('not_confirmed');
  });

  it('never says so of a call we made that nobody answered; one that was answered, or came in, counts (ca3-c)', () => {
    const out = { direction: 'outbound', status: 'failed', answered_at: null };
    for (const checkedTo of [null, ago(60)]) expect(voiceConfirmation(call(out), NOW, checkedTo)).toBe('waiting');
    expect(voiceConfirmation(call({ ...out, provider_confirmed_at: ago(10) }), NOW, null)).toBe('confirmed');
    for (const change of [{ answered_at: ago(3660) }, { status: 'unknown' }, { direction: 'inbound' }]) expect(voiceConfirmation(call({ ...out, ...change }), NOW, ago(60))).toBe('not_confirmed');
  });
});

describe('voiceProvenSql', () => {
  it('names the columns under the alias', () => {
    expect(voiceProvenSql('vc').sql).toBe("(vc.channel <> 'pstn' OR vc.provider_confirmed_at IS NOT NULL)");
  });

  it('refuses an alias that is not a plain name', () => {
    expect(() => voiceProvenSql('c; DROP TABLE voice_calls')).toThrow();
    expect(() => voiceProvenSql('c.x')).toThrow();
    expect(() => voiceProvenSql('')).toThrow();
  });
});

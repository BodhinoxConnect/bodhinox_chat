// AI calls in the Calls list (ca1-e), the parts without a database: the SQL aliases, the merge, the row, the confirmation
// time and masking. Visibility, paging and the filters are proved in call-list.integration.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ voiceCheckedTo: vi.fn() }));
vi.mock('./provider-check', () => ({ voiceCheckedTo: h.voiceCheckedTo }));

import type { PlacedCall } from '@/lib/calls/call-list';
import { checkedToFor, mergePlaced, toVoiceItem, voiceCallVisibleSql, voiceMissedSql, voiceReturnedSql, type VoiceCallRow } from './call-list';

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const NOW = new Date('2027-05-01T12:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const row = (change: Partial<VoiceCallRow> = {}): VoiceCallRow => ({
  id: id(1), channel: 'pstn', direction: 'inbound', status: 'completed', started_at: ago(60), cursor_at: '2027-05-01T11:00:00.000000Z',
  answered_at: ago(60), ended_at: ago(58), provider_confirmed_at: null, duration_seconds: 120, returned: null, remote_phone: null,
  contact_id: null, contact_name: null, contact_phone: null, line_id: null, line_label: null, agent_id: null, agent_name: null,
  started_by: null, started_by_name: null, recording: 'none', language: 'hi-IN', ended_by: 'caller', end_reason: 'caller_hung_up', recording_seconds: null, ...change,
});
afterEach(() => { h.voiceCheckedTo.mockReset(); });

describe('the SQL rules', () => {
  it('are built only over a plain alias', () => {
    for (const build of [voiceCallVisibleSql, voiceMissedSql, voiceReturnedSql]) {
      expect(build('c')).toContain('c.');
      for (const alias of ['c; DROP TABLE x', 'c.id', 'C', '']) expect(() => build(alias)).toThrow('Invalid SQL alias');
    }
  });
});

describe('mergePlaced', () => {
  const placed = (at: string, n: number, item = String(n)): PlacedCall<string> => ({ at: `2027-05-01T10:00:00.${at}Z`, id: id(n), item });
  it('puts both lists in one order, by the microsecond and then by id, newest first', () => {
    const merged = mergePlaced([placed('000500', 4), placed('000500', 2), placed('000100', 9)], [placed('000501', 1), placed('000500', 3), placed('000099', 8)]);
    expect(merged.map((r) => r.item)).toEqual(['1', '4', '3', '2', '9', '8']);
    expect(mergePlaced([], [placed('1', 1)])).toHaveLength(1);
  });
});

describe('toVoiceItem', () => {
  it('names only the fields of the list, never the language, the end reason or who ended it', () => {
    const item = toVoiceItem(row({ line_id: id(2), line_label: 'Front desk', agent_id: id(3), agent_name: 'Asha', recording: 'ready' }), false, NOW, NOW);
    expect(item).toEqual({
      kind: 'voice', id: id(1), channel: 'pstn', direction: 'inbound', status: 'completed', started_at: ago(60).toISOString(),
      answered_at: ago(60).toISOString(), ended_at: ago(58).toISOString(), duration_seconds: 120, returned: null, contact: null, remote_phone: null,
      line: { id: id(2), label: 'Front desk' }, agent: { id: id(3), name: 'Asha' }, confirmation: 'not_confirmed', started_by: null, recording: 'ready',
    });
  });

  it('masks the number of the contact and the number of the caller, and nothing else', () => {
    const known = row({ contact_id: id(2), contact_name: ' Ravi ', contact_phone: '+919876543210' });
    const unknown = row({ remote_phone: '919876543210' });
    for (const call of [known, unknown]) {
      expect(JSON.stringify(toVoiceItem(call, false, null, NOW))).toContain('919876543210');
      const masked = toVoiceItem(call, true, null, NOW);
      expect(JSON.stringify(masked)).not.toContain('9876543210');
      expect(masked.contact?.phone ?? masked.remote_phone).toMatch(/\d{2}$/);
    }
    expect(toVoiceItem(known, true, null, NOW).contact?.name).toBe('Ravi');
    expect(toVoiceItem(row(), true, null, NOW).remote_phone).toBeNull();
  });
});

describe('checkedToFor', () => {
  it('asks how far the records were read only when a call would otherwise say "not confirmed"', async () => {
    h.voiceCheckedTo.mockResolvedValue(ago(1));
    const quiet = [row({ channel: 'web_test' }), row({ provider_confirmed_at: ago(50) }), row({ ended_at: null, status: 'in_progress' }), row({ ended_at: ago(5) })];
    expect(await checkedToFor(quiet, NOW)).toBeNull();
    expect(await checkedToFor([], NOW)).toBeNull();
    expect(h.voiceCheckedTo).not.toHaveBeenCalled();
    expect(await checkedToFor([...quiet, row()], NOW)).toEqual(ago(1));
    expect(h.voiceCheckedTo).toHaveBeenCalledTimes(1);
  });

  it('gives "cannot check", not "not confirmed", when that read fails or the records end before the call', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.voiceCheckedTo.mockRejectedValue(new Error('SELECT 919876543210'));
    const checkedTo = await checkedToFor([row()], NOW);
    expect(toVoiceItem(row(), false, checkedTo, NOW).confirmation).toBe('cannot_check');
    expect(JSON.stringify(log.mock.calls)).not.toContain('9198');
    expect(toVoiceItem(row(), false, ago(59), NOW).confirmation).toBe('cannot_check');
    expect(toVoiceItem(row(), false, ago(57), NOW).confirmation).toBe('not_confirmed');
  });
});

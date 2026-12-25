// Call history (v2.0-d), the parts without a database: the filter, the cursor, the SQL aliases and the CSV file.
import { describe, expect, it } from 'vitest';

import {
  callReturnedSql, callsCsv, callVisibleSql, decodeCallCursor, encodeCallCursor, parseCallFilter, type CallListItem,
} from './call-list';
import { CallError } from './errors';

const ID = '11111111-1111-4111-8111-111111111111';
const parse = (query: string) => parseCallFilter(new URLSearchParams(query));
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (error) {
    return error instanceof CallError ? `${error.code} ${error.status}` : String(error);
  }
};

describe('parseCallFilter', () => {
  it('has defaults and accepts every tab and filter', () => {
    expect(parse('')).toEqual({ tab: 'all', numberId: null, agentId: null, contactId: null, conversationId: null, from: null, to: null, limit: 30, cursor: null });
    for (const tab of ['all', 'missed', 'incoming', 'outgoing']) expect(parse(`tab=${tab}`).tab).toBe(tab);
    expect(parse(`number_id=${ID}&agent_id=${ID}&contact_id=${ID}&conversation_id=${ID}&limit=100&from=2027-01-01T00:00:00Z&to=2028-01-02T00:00:00.000Z`))
      .toMatchObject({ numberId: ID, agentId: ID, contactId: ID, conversationId: ID, limit: 100, from: new Date('2027-01-01T00:00:00Z') });
  });

  it('refuses anything malformed', () => {
    for (const query of ['tab=live', 'number_id=1', 'agent_id=x', 'contact_id=x', `conversation_id=${ID}'`, 'limit=0', 'limit=101', 'limit=1.5', 'limit=ten',
      'from=2027-01-01', 'to=tomorrow', 'from=2027-01-02T00:00:00Z&to=2027-01-02T00:00:00Z', 'from=2027-01-03T00:00:00Z&to=2027-01-02T00:00:00Z',
      'from=2026-01-01T00:00:00Z&to=2027-01-03T00:00:00Z']) {
      expect(codeOf(() => parse(query)), query).toBe('invalid_filter 400');
    }
  });

  it('reads the filters of the combined list (ca1-e) only when they are named', () => {
    for (const source of ['all', 'whatsapp', 'voice']) expect(parse(`include=voice&source=${source}`).source).toBe(source);
    expect(parse(`include=voice&line_id=${ID}`)).toMatchObject({ lineId: ID });
    expect(Object.keys(parse('include=voice'))).toEqual(Object.keys(parse('')));
    for (const query of ['include=voice&source=ai', 'include=voice&line_id=1']) expect(codeOf(() => parse(query)), query).toBe('invalid_filter 400');
    // Without include=voice they are unknown names, ignored as every unknown name always was (the list and the CSV export).
    for (const query of ['source=ai', 'source=voice', 'line_id=1', `line_id=${ID}`, 'include=all&source=ai', 'include=voice,x']) expect(parse(query), query).toEqual(parse(''));
  });

  it('round-trips a cursor and refuses a malformed one', () => {
    const at = '2027-01-01T10:00:00.123456Z';
    for (const cursor of [{ p: 0, at, id: ID }, { p: 1, at, id: ID }, { p: 1 }] as const) {
      expect(decodeCallCursor(encodeCallCursor(cursor))).toEqual(cursor);
      expect(parse(`cursor=${encodeCallCursor(cursor)}`).cursor).toEqual(cursor);
    }
    expect(decodeCallCursor(null)).toBeNull();
    const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of ['nonsense', raw(null), raw([]), raw({ p: 2 }), raw({ at, id: ID }), raw({ p: 0, at }), raw({ p: 0, at, id: 'x' }),
      raw({ p: 0, at: '2027-02-31T10:00:00.123456Z', id: ID }), raw({ p: 0, at: 'now', id: ID })]) {
      expect(codeOf(() => decodeCallCursor(bad)), bad).toBe('invalid_cursor 400');
    }
  });

  it('builds SQL only over a plain alias', () => {
    expect(callVisibleSql('c')).toContain('cv.id = c.conversation_id');
    for (const alias of ['c; DROP TABLE x', 'c.id', '']) {
      expect(() => callVisibleSql(alias)).toThrow('Invalid SQL alias');
      expect(() => callReturnedSql(alias)).toThrow('Invalid SQL alias');
    }
  });
});

describe('callsCsv', () => {
  const call: CallListItem = {
    id: ID, direction: 'inbound', status: 'missed', started_at: '2027-01-01T10:00:00.000Z', accepted_at: null, ended_at: '2027-01-01T10:00:20.000Z',
    duration_seconds: null, ring_seconds: 20, returned: false, conversation_id: null,
    contact: { id: ID, name: 'Asha "A", line\ntwo', phone: '+919876543210' }, number: { id: ID, label: '=SUM(A1)' }, answered_by: null,
  };

  it('starts with a BOM, uses CRLF, escapes quotes and neutralises formulas', () => {
    const csv = callsCsv([call, { ...call, returned: null, contact: { id: ID, name: '+cmd', phone: null }, number: { id: ID, label: '@x' },
      answered_by: { id: ID, name: '-1+2' }, duration_seconds: 65 }], 'Asia/Kolkata');
    expect(csv.startsWith('\uFEFF"Started at","Direction","Status","Returned","Contact","Phone","Number","Answered by","Ring seconds","Talk seconds","Ended at","Call ID"\r\n')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('"2027-01-01T15:30:00+05:30","inbound","missed","no","Asha ""A"", line\ntwo","+919876543210","\'=SUM(A1)"');
    expect(csv).toContain(`"'+cmd","","'@x","'-1+2","20","65"`);
  });
});

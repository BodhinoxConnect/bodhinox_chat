import { describe, expect, it } from 'vitest';
import {
  decodeMessageLogCursor, encodeMessageLogCursor, messageLogCsvHeader, messageLogCsvLine, parseMessageLogQuery, toMessageLogItem,
  type MessageLogRow,
} from './message-log';
import { parseMessageLogExportParams } from './message-log-export';

const ID = '11111111-1111-4111-8111-111111111111';
const row = (over: Partial<MessageLogRow> = {}): MessageLogRow => ({
  id: ID, created_at: new Date('2027-02-01T10:00:00.123Z'), cursor_at: '2027-02-01T10:00:00.123456Z', conversation_id: ID, channel: 'whatsapp',
  contact_id: ID, contact_name: 'Asha', contact_phone: '+919812345678', number_id: ID, number_label: 'Shop', ig_id: null, ig_username: null,
  source: 'team', sender_name: 'Ravi', content_type: 'text', template_name: null, campaign_id: null, campaign_name: null, status: 'sent',
  error_code: null, pricing_category: null, pricing_billable: null, ...over,
});
const parse = (query: string) => parseMessageLogQuery(new URLSearchParams(query));

describe('parseMessageLogQuery', () => {
  it('reads known filters and defaults to 50 rows', () => {
    expect(parse('')).toEqual({ source: null, status: null, phone: null, cursor: null, limit: 50 });
    expect(parse('source=api&status=failed&phone=%2B91 98123-45678&limit=100'))
      .toEqual({ source: 'api', status: 'failed', phone: '+91 98123-45678', cursor: null, limit: 100 });
  });

  it.each(['source=robot', 'status=gone', 'limit=0', 'limit=101', 'limit=5.5', 'limit=-1', 'cursor=x', 'phone=abc', 'phone=%2B', 'phone=1%27--'])(
    'refuses %s', (query) => expect(() => parse(query)).toThrow());

  it('round-trips a cursor with its microseconds and refuses a forged one', () => {
    const cursor = { at: '2027-02-01T10:00:00.123456Z', id: ID };
    expect(decodeMessageLogCursor(encodeMessageLogCursor(cursor))).toEqual(cursor);
    expect(decodeMessageLogCursor(null)).toBeNull();
    for (const bad of [{ at: '2027-02-31T10:00:00.123456Z', id: ID }, { at: '2027-02-01', id: ID }, { at: cursor.at, id: 'x' }])
      expect(() => decodeMessageLogCursor(encodeMessageLogCursor(bad))).toThrow();
  });
});

describe('toMessageLogItem', () => {
  it('masks the number when asked and never carries message text or Meta error text', () => {
    const full = { ...row(), content_text: 'secret words', error_title: 'raw', error_details: 'raw' } as MessageLogRow;
    expect(toMessageLogItem(full, false).contact.phone).toBe('+919812345678');
    const masked = toMessageLogItem(full, true);
    expect(masked.contact.phone).not.toContain('98123');
    expect(JSON.stringify(masked)).not.toMatch(/secret words|raw|9812345678/);
  });

  it('names a sender only for a teammate, a campaign when there is one, and an Instagram account', () => {
    expect(toMessageLogItem(row(), false).sender_name).toBe('Ravi');
    expect(toMessageLogItem(row({ source: 'automation' }), false).sender_name).toBeNull();
    expect(toMessageLogItem(row({ source: 'campaign', campaign_id: ID, campaign_name: 'Diwali' }), false).campaign).toEqual({ id: ID, name: 'Diwali' });
    expect(toMessageLogItem(row({ channel: 'instagram', number_id: null, ig_id: ID, ig_username: 'shop' }), false).number).toEqual({ id: ID, label: '@shop' });
  });

  it('maps failures: a listed WhatsApp code, no code for another channel, uncertain for unknown, none when sent', () => {
    expect(toMessageLogItem(row({ status: 'failed', error_code: 131047 }), false).failure).toMatchObject({ code: 131047, reason: 'window_closed' });
    expect(toMessageLogItem(row({ status: 'failed', error_code: 131047, channel: 'instagram' }), false).failure?.code).toBeNull();
    expect(toMessageLogItem(row({ status: 'unknown' }), false).failure).toMatchObject({ code: null, reason: 'outcome_unclear' });
    expect(toMessageLogItem(row({ error_code: 131047 }), false).failure).toBeNull();
  });
});

describe('the CSV', () => {
  it('quotes separators, quotes and newlines, neutralises formulas and ends lines with CRLF', () => {
    const line = messageLogCsvLine(toMessageLogItem(row({ contact_name: '=HYPERLINK("x")', number_label: 'a,b' }), false), undefined, 'Asia/Kolkata');
    expect(line.endsWith('\r\n')).toBe(true);
    expect(line).not.toMatch(/(^|,)"?=/);
    expect(line).toContain('"a,b"');
    expect(line).toContain('""x""');
    // csvCell keeps a plain '+digits' phone number as it is.
    for (const start of ['+1-x', '-1', '@x', '=1'])
      expect(messageLogCsvLine(toMessageLogItem(row(), false), start, 'UTC')).not.toContain(`,"${start}"`);
    expect(messageLogCsvLine(toMessageLogItem(row(), false), 'two\nlines', 'UTC')).toContain('"two\nlines"');
  });

  it('has the text column only when text is included', () => {
    expect(messageLogCsvHeader(false)).not.toContain('Text');
    expect(messageLogCsvHeader(true)).toContain('Text');
    const cells = (line: string) => line.split(',').length;
    const item = toMessageLogItem(row(), false);
    expect(cells(messageLogCsvLine(item, undefined, 'UTC'))).toBe(cells(messageLogCsvHeader(false)));
    expect(cells(messageLogCsvLine(item, null, 'UTC'))).toBe(cells(messageLogCsvHeader(true)));
  });
});

describe('parseMessageLogExportParams', () => {
  const good = { channel: null, numberId: ID, source: 'ai', status: null, contactIds: [ID], includeText: false };
  it('accepts exactly the known shape', () => {
    expect(parseMessageLogExportParams(good)).toEqual(good);
    for (const bad of [null, [], {}, { ...good, extra: 1 }, { ...good, source: 'x' }, { ...good, numberId: '1' }, { ...good, includeText: 'true' },
      { ...good, contactIds: ['1'] }, { ...good, contactIds: Array(11).fill(ID) }, { ...good, channel: 'sms' }])
      expect(parseMessageLogExportParams(bad)).toBeNull();
  });
});

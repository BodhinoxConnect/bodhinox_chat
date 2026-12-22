import { describe, expect, it } from 'vitest';
import { checkPastedNumbers, csvValueColumns, parseBroadcastCsv, PASTE_LIMITS, recheckedCsv, withCsvCountryCode } from './broadcast-csv';

describe('parseBroadcastCsv', () => {
  it('parses phone + name into the audience shape', () => {
    const result = parseBroadcastCsv(
      `phone,name
+15551230000,Ada
+15559990000,Grace`
    );

    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 0,
      contacts: [
        { phone: '+15551230000', name: 'Ada' },
        { phone: '+15559990000', name: 'Grace' },
      ],
    });
  });

  it('omits name when the column is absent', () => {
    const result = parseBroadcastCsv(`phone\n+15551230000`);
    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 0,
      contacts: [{ phone: '+15551230000' }],
    });
  });

  it('drops the extra columns the importer understands', () => {
    const result = parseBroadcastCsv(
      `phone,name,email,company,tags
+15551230000,Ada,ada@example.com,Analytical Engines,"VIP, Lead"`
    );
    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 0,
      contacts: [{ phone: '+15551230000', name: 'Ada' }],
    });
  });

  it('tolerates any column order', () => {
    const result = parseBroadcastCsv(`name,phone\nAda,+15551230000`);
    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 0,
      contacts: [{ phone: '+15551230000', name: 'Ada' }],
    });
  });

  // The downstream upsert inserts against UNIQUE (account_id,
  // phone_normalized) (migration 022). If two spellings of one number
  // both reached it, the whole broadcast would die on a 23505 — so
  // collapsing them here is the fix, not a nicety.
  it('collapses differently-formatted spellings of the same number', () => {
    const result = parseBroadcastCsv(
      `phone,name
+1 (555) 123-0000,Ada
+1-555-123-0000,Ada Again`
    );

    expect(result).toEqual({
      ok: true,
      duplicates: 1,
      invalid: 0,
      contacts: [{ phone: '+1 (555) 123-0000', name: 'Ada' }],
    });
  });

  // A national-format number has no country code, so Meta reads its
  // leading digits as one: "4155551212" (US) is delivered to +41
  // (Switzerland). Rows without a leading `+` are refused and counted,
  // not silently dropped, so a whole-file export from a spreadsheet that
  // stripped the `+` is visible to the user before anything is sent
  // (issue #586).
  it('rejects rows without a leading + and reports them as invalid', () => {
    const result = parseBroadcastCsv(
      `phone,name
4155551212,National US
+14155551212,Ada
9876543210,National IN`
    );

    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 2,
      contacts: [{ phone: '+14155551212', name: 'Ada' }],
    });
  });

  it('reports no_valid_rows when every number lacks a country code', () => {
    expect(parseBroadcastCsv(`phone,name\n4155551212,Ada`)).toEqual({
      ok: false,
      error: 'no_valid_rows',
    });
  });

  it('reports a missing phone header distinctly from an empty file', () => {
    expect(parseBroadcastCsv(`name,email\nAda,ada@example.com`)).toEqual({
      ok: false,
      error: 'missing_phone_column',
    });
    // No header at all reads the same way — there is no `phone` column.
    expect(parseBroadcastCsv('')).toEqual({
      ok: false,
      error: 'missing_phone_column',
    });
  });

  it('reports no_valid_rows when the header is good but no number is', () => {
    expect(parseBroadcastCsv(`phone,name\n,Ada\n"",Grace`)).toEqual({
      ok: false,
      error: 'no_valid_rows',
    });
  });

  it('keeps other columns as values and, when asked, repeated numbers as their own rows', () => {
    const csv = `phone,name,order_id,amount\n+15551230000,Ada,A1,10\n+1 555 123 0000,Ada,A2,20\n4155551212,Bad,A3,30`;
    const deduped = parseBroadcastCsv(csv, { withValues: true });
    expect(deduped).toMatchObject({ ok: true, duplicates: 1, invalid: 1 });
    expect(deduped.ok && deduped.contacts).toEqual([
      { phone: '+15551230000', name: 'Ada', values: { name: 'Ada', order_id: 'A1', amount: '10' } },
    ]);
    const all = parseBroadcastCsv(csv, { withValues: true, keepDuplicates: true });
    expect(all.ok && all.contacts.map((c) => c.values?.order_id)).toEqual(['A1', 'A2']);
    expect(all.ok && csvValueColumns(all.contacts)).toEqual(['name', 'order_id', 'amount']);
  });

  it('handles CRLF line endings and a trailing newline', () => {
    const result = parseBroadcastCsv(
      'phone,name\r\n+15551230000,Ada\r\n+15559990000,Grace\r\n'
    );
    expect(result).toEqual({
      ok: true,
      duplicates: 0,
      invalid: 0,
      contacts: [
        { phone: '+15551230000', name: 'Ada' },
        { phone: '+15559990000', name: 'Grace' },
      ],
    });
  });
});

describe('parseBroadcastCsv with the number check', () => {
  const csv = 'phone,name,city\n9876543210,Asha,Pune\n+91 98765 43210,Again,Delhi\n09876543210,Third,Agra\n+447700900123,Uma,London\n12345,Bad,X\n+91 0123456789,Bad,Y';

  it('reads national numbers in the default country, drops repeats and impossible numbers, and counts each', () => {
    const result = parseBroadcastCsv(csv, { withValues: true, check: { defaultCountryCode: '91' } });
    expect(result).toEqual({ ok: true, completed: 1, duplicates: 2, invalid: 2, contacts: [
      { phone: '+919876543210', name: 'Asha', values: { name: 'Asha', city: 'Pune' } },
      { phone: '+447700900123', name: 'Uma', values: { name: 'Uma', city: 'London' } },
    ] });
  });

  it('keeps every valid row when duplicates are allowed', () => {
    const result = parseBroadcastCsv(csv, { keepDuplicates: true, check: { defaultCountryCode: '91' } });
    expect(result).toMatchObject({ ok: true, completed: 2, duplicates: 0, invalid: 2 });
    expect(result.ok && result.contacts.map((c) => c.phone)).toEqual(['+919876543210', '+919876543210', '+919876543210', '+447700900123']);
  });

  it('changes nothing without the check', () => {
    const result = parseBroadcastCsv(csv);
    expect(result).toEqual({ ok: true, duplicates: 0, invalid: 3, contacts: [
      { phone: '+91 98765 43210', name: 'Again' }, { phone: '+447700900123', name: 'Uma' }, { phone: '+91 0123456789', name: 'Bad' },
    ] });
  });

  it('has no valid rows without a country code', () => {
    expect(parseBroadcastCsv('phone\n9876543210', { check: { defaultCountryCode: null } })).toEqual({ ok: false, error: 'no_valid_rows' });
  });
});

describe('checkPastedNumbers', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `98765${String(10000 + i)}`).join('\n');

  it('splits on lines, commas, semicolons and tabs but never on spaces', () => {
    expect(checkPastedNumbers('+91 98765 43210\r\n9876543211, 9876543212;9876543213\t9876543214,,\n', '91')).toEqual({
      numbers: ['919876543210', '919876543211', '919876543212', '919876543213', '919876543214'], completed: 4, duplicates: 0, invalid: 0, tooMany: false,
    });
  });

  it('counts repeats and unusable entries', () => {
    expect(checkPastedNumbers('9876543210\n+919876543210\n123\nabc', '91')).toEqual({ numbers: ['919876543210'], completed: 1, duplicates: 1, invalid: 2, tooMany: false });
    expect(checkPastedNumbers(' \n', '91')).toEqual({ numbers: [], completed: 0, duplicates: 0, invalid: 0, tooMany: false });
  });

  it('takes 500 entries and refuses 501', () => {
    expect(checkPastedNumbers(many(PASTE_LIMITS.numbers), '91').numbers).toHaveLength(500);
    expect(checkPastedNumbers(many(PASTE_LIMITS.numbers + 1), '91')).toMatchObject({ numbers: [], tooMany: true });
  });
});

describe('another country code for a picked CSV', () => {
  const picked = { type: 'csv' as const, csvText: 'phone\n9876543210\n+14155551212', csvContacts: [{ phone: '+14155551212' }], excludeTagIds: ['t'], consentConfirmed: true };

  it('reads the file again and asks for consent again', () => {
    const next = withCsvCountryCode(picked, '91');
    expect(next.csvContacts?.map((row) => row.phone)).toEqual(['+919876543210', '+14155551212']);
    expect(next).toMatchObject({ csvCountryCode: '91', consentConfirmed: false, excludeTagIds: ['t'] });
    expect(withCsvCountryCode({ ...picked, csvText: 'phone\n98' }, '91').csvContacts).toBeUndefined();
  });

  it('checks a file picked before the tools loaded once, and never a draft without its file', () => {
    const next = recheckedCsv(picked, '91');
    expect(next?.csvContacts).toHaveLength(2);
    expect(recheckedCsv(next!, '91')).toBeNull();
    // No connected number: checked without a default code, and still only once.
    expect(recheckedCsv(picked, null)).toMatchObject({ csvCountryCode: '' });
    expect(recheckedCsv({ ...picked, csvText: undefined }, '91')).toBeNull();
    expect(recheckedCsv({ type: 'all' }, '91')).toBeNull();
  });
});

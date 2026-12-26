import { describe, expect, it } from 'vitest';
import { parseReviewCsv } from './review-import';

// Backlog 335: reading a review file, before any database.
const NOW = new Date('2026-12-26T09:00:00Z');
const parse = (csv: string) => parseReviewCsv(csv, NOW);
const one = (cells: string, header = 'sku,stars,date,text,name') => parse(`${header}\n${cells}`);
const code = (csv: string) => { try { parse(csv); return null; } catch (error) { return error as { code: string; field?: string }; } };

describe('parseReviewCsv', () => {
  it('reads the columns of a review app, keeps one letter of the name and nothing of an email or phone column', () => {
    const { rows, errors } = parse('product_handle;rating;body;review_date;reviewer_name;reviewer_email;phone\nNeem-Soap;5;"Good; really";2026-01-31 08:00:00 UTC;ravi kumar;ravi@example.invalid;+919700011122');
    expect(errors).toEqual([]);
    expect(rows).toEqual([{ row: 2, sku: '', handle: 'neem-soap', rating: 5, body: 'Good; really', day: '2026-01-31', initial: 'R.' }]);
  });

  it('takes whole stars and real days, year first', () => {
    const stars = (v: string) => one(`A,${v},2026-01-01,,`).rows[0]?.rating ?? null;
    expect(['1', '5', '5.0', '0', '6', '4.5', '', 'five', '★★★'].map(stars)).toEqual([1, 5, 5, null, null, null, null, null, null]);
    const day = (v: string) => one(`A,5,${v},,`).rows[0]?.day ?? null;
    expect(['2026-3-1', '2026/03/01', '2026-03-01T23:59:59+05:30', '2024-02-29', '2026-12-27'].map(day)).toEqual(['2026-03-01', '2026-03-01', '2026-03-01', '2024-02-29', '2026-12-27']);
    expect(['', '01/03/2026', '2026-02-30', '2026-13-01', '1999-12-31', '2026-12-28', '2026-03-011'].map(day)).toEqual(Array(7).fill(null));
  });

  it('cleans the text, and refuses one that is too long or not UTF-8 instead of cutting it', () => {
    expect(one('A,5,2026-01-01,"two\nlines\u0000 \ud800here",').rows[0].body).toBe('two lines here');
    expect(one("A,5,2026-01-01,'=1+1,").rows[0].body).toBe('=1+1');
    expect(one(`A,5,2026-01-01,${'😀'.repeat(1000)},`).rows[0].body).toHaveLength(2000);
    expect(one(`A,5,2026-01-01,${'x'.repeat(1001)},`).errors).toEqual([{ row: 2, field: 'text', code: 'too_long' }]);
    expect(one('A,5,2026-01-01,caf\uFFFD,').errors).toEqual([{ row: 2, field: 'text', code: 'encoding' }]);
    // An email as the name gives its first letter; a number none.
    expect([one('A,5,2026-01-01,,zoe@example.invalid').rows[0].initial, one('A,5,2026-01-01,,+9197').rows[0].initial]).toEqual(['Z.', null]);
  });

  it('refuses a file without the needed columns, without rows or with more than 1,000', () => {
    expect(code('')).toMatchObject({ code: 'csv_empty' });
    expect(code('sku,stars,date')).toMatchObject({ code: 'csv_empty' });
    for (const header of ['stars,date', 'sku,date', 'sku,stars', 'email,phone']) expect(code(`${header}\n1,2`)).toMatchObject({ code: 'invalid', field: 'columns' });
    expect(code('sku,stars,date\n"open')).toMatchObject({ code: 'csv_unterminated_quote' });
    const rows = (n: number) => `sku,stars,date\n${'A,5,2026-01-01\n'.repeat(n)}`;
    expect(parse(rows(1000)).rows).toHaveLength(1000);
    expect(code(rows(1001))).toMatchObject({ code: 'csv_too_many_rows' });
  });
});

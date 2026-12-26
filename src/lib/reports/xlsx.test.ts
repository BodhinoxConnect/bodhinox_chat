import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { toXlsx, XLSX_MAX_CELL_CHARS, xlsxCell, xlsxSheetName } from './xlsx';

async function open(bytes: Uint8Array) {
  const zip = await JSZip.loadAsync(bytes);
  const text = (path: string) => zip.file(path)?.async('string') ?? Promise.resolve('');
  const sheets = Object.keys(zip.files).filter((f) => /^xl\/worksheets\/sheet[^/]*\.xml$/.test(f)).sort();
  return { zip, text, sheets, all: (await Promise.all([...sheets, 'xl/sharedStrings.xml'].map(text))).join('\n') };
}

describe('the Excel writer', () => {
  it('writes a workbook with a header row, text cells and numeric cells', async () => {
    const book = await open(await toXlsx({ name: 'Campaigns', columns: ['name', 'sent'], rows: [['Diwali & "Eid" <b>', 42.5], [null, 0]] }));
    expect(book.zip.file('[Content_Types].xml')).toBeTruthy();
    expect(await book.text('xl/workbook.xml')).toContain('name="Campaigns"');
    expect(book.sheets).toHaveLength(1);
    expect(book.all).toContain('sent');
    expect(book.all).toContain('Diwali &amp;');
    expect(book.all).toContain('<v>42.5</v>');
    expect(book.all).toContain('<v>0</v>');
  });

  it('never writes a formula: text that looks like one keeps an apostrophe', async () => {
    const risky = ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\t=1', '\r=1'];
    const book = await open(await toXlsx({ name: 'R', columns: ['=A1'], rows: [...risky, '+919876543210'].map((v) => [v]) }));
    expect(book.all).not.toMatch(/<f[ >/]/);
    expect(xlsxCell('=1')).toEqual({ value: "'=1", type: String });
    for (const text of risky) expect((xlsxCell(text) as { value: string }).value.startsWith("'")).toBe(true);
    expect(xlsxCell('+919876543210')).toEqual({ value: '+919876543210', type: String });
    expect(book.all).toContain('>+919876543210<');
    expect(book.all).toMatch(/>(&apos;|&#39;|')\+1\+1</);
  });

  it('cleans what a file cannot hold and cuts a cell at Excel\'s limit', () => {
    expect(xlsxCell('a\u0000b\u0008c\uFFFFd\uD800e')).toEqual({ value: 'abcde', type: String });
    expect(xlsxCell('line\nnext')).toEqual({ value: 'line\nnext', type: String });
    expect((xlsxCell('x'.repeat(40_000)) as { value: string }).value).toHaveLength(XLSX_MAX_CELL_CHARS);
    // A cut in the middle of an emoji drops the half that is left.
    expect((xlsxCell('x'.repeat(XLSX_MAX_CELL_CHARS - 1) + '\u{1F600}') as { value: string }).value).toHaveLength(XLSX_MAX_CELL_CHARS - 1);
    expect([xlsxCell(null), xlsxCell(undefined), xlsxCell(''), xlsxCell('\u0001')]).toEqual([null, null, null, null]);
    expect(xlsxCell(NaN)).toEqual({ value: 'NaN', type: String });
    expect(xlsxCell(new Date('2026-12-01T00:00:00Z'))).toEqual({ value: '2026-12-01T00:00:00.000Z', type: String });
  });

  it('gives sheets legal names of at most 31 characters', () => {
    expect(xlsxSheetName("'Sales [2026]: A/B?*\\'")).toBe('Sales 2026 A B');
    expect(xlsxSheetName('x'.repeat(50))).toHaveLength(31);
    expect(xlsxSheetName('[]')).toBe('Report');
  });

  it('writes one sheet per table, with names that differ', async () => {
    const sheet = { name: 'Team', columns: ['a'], rows: [['1']] };
    const book = await open(await toXlsx([sheet, { ...sheet, name: 'TEAM' }]));
    expect(book.sheets).toHaveLength(2);
    expect(await book.text('xl/workbook.xml')).toMatch(/name="Team"[\s\S]*name="TEAM 2"/);
  });
});

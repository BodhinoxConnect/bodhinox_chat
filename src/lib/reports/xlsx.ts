// v3.0-e: the one Excel writer (write-excel-file, MIT), for requested, scheduled and saved reports. Server only.
//
// Cells are text or numbers and nothing else: the library writes a formula only for a cell of type 'Formula', which is
// never used here, so text from a customer can never run. Text that looks like a formula also gets the apostrophe a
// CSV cell gets (csv-cell.ts), so it stays harmless when the sheet is saved as CSV and opened again.

import writeExcelFile from 'write-excel-file/node';
import { XLSX_CONTENT_TYPE } from '@/lib/analytics/report-download';
import { neutraliseFormula } from '@/lib/audience/csv-cell';

export { XLSX_CONTENT_TYPE };
/** Rows per file: the whole sheet is built in memory. CSV keeps its own, larger limit. */
export const XLSX_MAX_ROWS = 50_000;
/** Excel's own limit for one cell. */
export const XLSX_MAX_CELL_CHARS = 32_767;
const MAX_SHEET_NAME = 31;

export interface XlsxSheet {
  name: string;
  columns: string[];
  rows: unknown[][];
}

/** A name Excel accepts: no [ ] : * ? / \ or control characters, no apostrophe at either end, at most 31 characters. */
export function xlsxSheetName(name: string): string {
  const legal = cleanText(name).replace(/[[\]:*?/\\\t\n\r]/g, ' ').replace(/\s+/g, ' ');
  const cut = [...legal].reduce((out, char) => (out.length + char.length <= MAX_SHEET_NAME ? out + char : out), '');
  return cut.replace(/^['\s]+|['\s]+$/g, '') || 'Report';
}

/** Drops what an XML file cannot hold: control characters other than tab and line breaks, U+FFFE/FFFF and half surrogate pairs. */
function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

export type XlsxCell = { value: number; type: NumberConstructor } | { value: string; type: StringConstructor } | null;

/** One cell: a finite number as a number, nothing as an empty cell, everything else as text. */
export function xlsxCell(value: unknown): XlsxCell {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return { value, type: Number };
  const text = neutraliseFormula(cleanText(value instanceof Date ? value.toISOString() : String(value))).slice(0, XLSX_MAX_CELL_CHARS);
  // The cut may split a pair.
  return text ? { value: cleanText(text), type: String } : null;
}

/** One workbook with a bold header row per sheet. */
export async function toXlsx(sheets: XlsxSheet | XlsxSheet[]): Promise<Uint8Array> {
  const used = new Set<string>();
  const list = (Array.isArray(sheets) ? sheets : [sheets]).map((sheet) => {
    // Two sheets of a workbook cannot share a name (case ignored).
    const base = xlsxSheetName(sheet.name);
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, MAX_SHEET_NAME - String(i).length - 1).trimEnd()} ${i}`;
    used.add(name.toLowerCase());
    const header = sheet.columns.map((column) => {
      const cell = xlsxCell(column);
      return cell && { ...cell, fontWeight: 'bold' as const };
    });
    return { sheet: name, data: [header, ...sheet.rows.map((row) => row.map(xlsxCell))] };
  });
  return new Uint8Array(await writeExcelFile(list).toBuffer());
}

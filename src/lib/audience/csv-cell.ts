/**
 * Neutralise a spreadsheet formula (=, +, -, @, tab, CR) with a leading apostrophe.
 * A plain international number ('+' then digits only) cannot call a function,
 * so it is written as-is and other tools can read the phone column.
 */
export function neutraliseFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) && !/^\+\d+$/.test(text) ? `'${text}` : text;
}

/**
 * Quote a CSV cell and neutralise spreadsheet formulas (neutraliseFormula).
 * Client-safe (no server imports): the import modal's rejected-rows file uses it too.
 */
export function csvCell(value: unknown): string {
  const text = neutraliseFormula(value === null || value === undefined ? '' : value instanceof Date ? value.toISOString() : String(value));
  return `"${text.replace(/"/g, '""')}"`;
}

/** Rows as CSV text, every cell through csvCell. */
export function csvText(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map(csvCell).join(',')).join('\n');
}

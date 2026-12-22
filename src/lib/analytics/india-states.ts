/** Finds the Indian state a stored name stands for. Orders keep the state as it was typed or imported, so one state can have several spellings. Pure. */

import type { INDIA_SHAPES } from './india-map';
import type { VizRow } from './viz';

export type StateCode = keyof typeof INDIA_SHAPES;

/** The name shown, then other spellings. Two-letter codes are apart: some are also states of other countries. */
const NAMES: Record<StateCode, readonly [string, ...string[]]> = {
  AN: ['Andaman and Nicobar Islands', 'Andaman and Nicobar', 'Andaman Nicobar'],
  AP: ['Andhra Pradesh', 'Andhra'],
  AR: ['Arunachal Pradesh', 'Arunachal'],
  AS: ['Assam'],
  BR: ['Bihar'],
  CG: ['Chhattisgarh', 'Chattisgarh', 'Chhatisgarh', 'Chattisgadh'],
  CH: ['Chandigarh'],
  DH: ['Dadra and Nagar Haveli and Daman and Diu', 'Dadra and Nagar Haveli', 'Dadra Nagar Haveli', 'Daman and Diu', 'Daman Diu'],
  DL: ['Delhi', 'New Delhi', 'NCT of Delhi', 'Delhi NCT', 'Delhi NCR', 'National Capital Territory of Delhi'],
  GA: ['Goa'],
  GJ: ['Gujarat', 'Gujrat', 'Gujurat'],
  HP: ['Himachal Pradesh', 'Himachal'],
  HR: ['Haryana', 'Hariyana'],
  JH: ['Jharkhand'],
  JK: ['Jammu and Kashmir', 'Jammu Kashmir', 'Jammu', 'Kashmir', 'J and K'],
  KA: ['Karnataka', 'Karnatka'],
  KL: ['Kerala'],
  LA: ['Ladakh'],
  LD: ['Lakshadweep'],
  MH: ['Maharashtra', 'Maharastra', 'Maharashtra State'],
  ML: ['Meghalaya'],
  MN: ['Manipur'],
  MP: ['Madhya Pradesh'],
  MZ: ['Mizoram'],
  NL: ['Nagaland'],
  OD: ['Odisha', 'Orissa'],
  PB: ['Punjab'],
  PY: ['Puducherry', 'Pondicherry'],
  RJ: ['Rajasthan'],
  SK: ['Sikkim'],
  TN: ['Tamil Nadu', 'Tamilnadu'],
  TR: ['Tripura'],
  TS: ['Telangana', 'Telengana'],
  UK: ['Uttarakhand', 'Uttaranchal', 'Uttrakhand'],
  UP: ['Uttar Pradesh'],
  WB: ['West Bengal', 'Westbengal'],
};
/** Codes used besides those of the list: the older ones and those of ISO 3166-2. */
const OTHER_CODES: Record<string, StateCode> = { CT: 'CG', DD: 'DH', DN: 'DH', OR: 'OD', TG: 'TS', UA: 'UK', UT: 'UK' };

const plain = (text: string) => text.toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{M}]+/gu, '');
const BY_NAME = new Map((Object.keys(NAMES) as StateCode[]).flatMap((code) => NAMES[code].map((name) => [plain(name), code] as const)));

export const STATE_CODES = Object.keys(NAMES) as StateCode[];
export const stateName = (code: StateCode) => NAMES[code][0];

const bare = (text: string) => text.replace(/[.\s]+/g, '');
/** "TN", "IN-TN", "tn" or "T.N.". */
const codeOf = (text: string): StateCode | null => {
  const code = /^(?:in-)?([a-z]{2})$/i.exec(bare(text))?.[1].toUpperCase();
  return code ? OTHER_CODES[code] ?? (code in NAMES ? (code as StateCode) : null) : null;
};
const isCode = (text: string) => /^[a-z]{2}$/i.test(bare(text));

export interface OnMap {
  /** The rows of each state that has any; largest first. */
  states: { code: StateCode; rows: VizRow[]; value: number | null }[];
  /** What has no place on the map, in the order given. */
  off: VizRow[];
}

/**
 * Puts the rows of a chart by state on the map. Spellings of one state are added up where the figure can be; an average
 * cannot, so only one is drawn, the full name where there is one, and the others are listed.
 */
export function placeRows(rows: readonly VizRow[], additive: boolean): OnMap {
  // Mostly codes such as "CA" and "NY" mean the shop sells elsewhere, where "GA" is not Goa either. "NA" and "IN" say nothing.
  const foreign = rows.filter((r) => isCode(r.key) && !codeOf(r.key) && !['na', 'in'].includes(bare(r.key))).length;
  const indian = !foreign || foreign < rows.filter((r) => codeOf(r.key) || BY_NAME.has(plain(r.key))).length;
  const states = new Map<StateCode, OnMap['states'][number]>();
  const off: VizRow[] = [];
  for (const row of rows) {
    const value = row.values[0] ?? null;
    const code = row.key === 'none' || row.key === 'other' ? null : BY_NAME.get(plain(row.key)) ?? (indian || !isCode(row.key) ? codeOf(row.key) : null);
    const known = code && states.get(code);
    const full = (r: VizRow) => !!code && plain(r.key) === plain(stateName(code));
    if (known && !additive && value != null && full(row) && !full(known.rows[0])) {
      off.push(...known.rows.filter((r) => r.values[0]));
      Object.assign(known, { rows: [row], value });
      continue;
    }
    if (!code || (known && !additive)) { if (value) off.push(row); continue; }
    if (!known) states.set(code, { code, rows: [row], value });
    else { known.rows.push(row); if (value != null) known.value = (known.value ?? 0) + value; }
  }
  return { states: [...states.values()].sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity)), off };
}

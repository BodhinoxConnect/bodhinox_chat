import { describe, expect, it } from 'vitest';

import { INDIA_SHAPES } from './india-map';
import { placeRows, STATE_CODES, stateName } from './india-states';

const row = (key: string, value: number | null) => ({ key: key.toLowerCase(), label: key, values: [value] });
const codes = (...keys: string[]) => placeRows(keys.map((k) => row(k, 1)), false).states.map((s) => s.code);

describe('placeRows', () => {
  it('has a shape for every state, and finds each by its name and code', () => {
    expect([...STATE_CODES].sort()).toEqual(Object.keys(INDIA_SHAPES).sort());
    for (const code of STATE_CODES) expect([codes(stateName(code)), codes(code), codes(`IN-${code}`)]).toEqual([[code], [code], [code]]);
  });

  it('knows older names, other codes and other ways of writing', () => {
    expect(codes('Orissa', 'Pondicherry', 'Uttaranchal', 'NCT of Delhi', 'Jammu & Kashmir', 'tamilnadu ', 'TG', 'CT', 'U.P.', 'M. P.')).toEqual(['OD', 'PY', 'UK', 'DL', 'JK', 'TN', 'TS', 'CG', 'UP', 'MP']);
  });

  it('adds up two spellings of one state and keeps both rows for the menu', () => {
    const { states, off } = placeRows([row('TN', 40), row('Bihar', 45), row('Tamil Nadu', 11)], true);
    expect(states.map((s) => [s.code, s.value, s.rows.map((r) => r.key)])).toEqual([['TN', 51, ['tn', 'tamil nadu']], ['BR', 45, ['bihar']]]);
    expect(off).toEqual([]);
  });

  it('never adds up averages: the full name is drawn, the others are listed', () => {
    const { states, off } = placeRows([row('TN', 400), row('Tamil Nadu', 110), row('Tamilnadu', 90)], false);
    expect([states[0].value, states[0].rows.length, off.map((r) => r.label)]).toEqual([110, 1, ['TN', 'Tamilnadu']]);
  });

  it('names what has no place, and leaves out what is empty', () => {
    const { states, off } = placeRows([row('California', 5), row('none', 6), row('other', 2), row('Nowhere', 0), row('Goa', 0)], true);
    expect([states.map((s) => [s.code, s.value]), off.map((r) => r.key)]).toEqual([[['GA', 0]], ['california', 'none', 'other']]);
  });

  it('does not take the codes of another country for Indian states', () => {
    expect(placeRows([row('CA', 5), row('GA', 3), row('NY', 2)], true).states).toEqual([]);
    expect(codes('MH', 'KA', 'NA', 'XX')).toEqual(['MH', 'KA']);
  });
});

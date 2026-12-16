import { describe, expect, it } from 'vitest';
import { CONTACT_COLUMNS, parseContactColumnChoice, storedContactColumns } from './column-ids';

describe('parseContactColumnChoice', () => {
  it('accepts known unique ids and returns them in table order', () => {
    expect(parseContactColumnChoice(['created', 'email', 'channels'])).toEqual(['channels', 'email', 'created']);
    expect(parseContactColumnChoice([])).toEqual([]);
    expect(parseContactColumnChoice([...CONTACT_COLUMNS])).toEqual([...CONTACT_COLUMNS]);
  });

  it('rejects unknown ids, duplicates, non-strings, too many and non-arrays', () => {
    for (const value of [
      ['phone'], ['tags', 'tags'], ['Tags'], [1], [null], [{ id: 'tags' }],
      [...CONTACT_COLUMNS, 'channels'], 'tags', null, undefined, {}, { 0: 'tags', length: 1 },
    ]) expect(parseContactColumnChoice(value), JSON.stringify(value)).toBeNull();
  });
});

describe('storedContactColumns', () => {
  it('keeps known ids in table order and falls back to null when unset or malformed', () => {
    expect(storedContactColumns(['email', 'gone', 'tags'])).toEqual(['tags', 'email']);
    expect(storedContactColumns([])).toEqual([]);
    expect(storedContactColumns(null)).toBeNull();
    expect(storedContactColumns(undefined)).toBeNull();
    expect(storedContactColumns('tags')).toBeNull();
  });
});

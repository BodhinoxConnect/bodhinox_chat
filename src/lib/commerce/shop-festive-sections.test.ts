import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FESTIVE_IDS, festiveSections } from './shop-festive-sections';
import { parseThemeSettings, ShopThemeError } from './shop-templates';

const words = JSON.parse(readFileSync('messages/en.json', 'utf8')).Commerce.storeReady as Record<string, unknown>;
const t = (key: string): string => {
  const value = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], words);
  if (typeof value !== 'string') throw new Error(key);
  return value;
};

describe('festival looks', () => {
  it('are sections the shop can save, in its own colors, without dates', () => {
    for (const id of FESTIVE_IDS) {
      let n = 0;
      const sections = festiveSections(id, t, () => `test00${n++}`);
      expect(sections.map((s) => s.type)).toEqual(['blocks', 'product_grid']);
      expect(t(`festive.${id}.name`)).toBeTruthy();
      for (const { style } of sections) {
        expect(style?.backColor).toBeUndefined();
        expect(style?.from ?? style?.until).toBeUndefined();
      }
    }
  });
});

describe('colors of the shop owner', () => {
  it('are kept with their names, at most six', () => {
    expect(parseThemeSettings({ ownColors: [{ name: ' Deep  red ', color: '#AA0011' }, { color: '#000000' }] }).ownColors)
      .toEqual([{ name: 'Deep red', color: '#aa0011' }, { name: '', color: '#000000' }]);
    expect(parseThemeSettings({ ownColors: [] })).not.toHaveProperty('ownColors');
  });
  it('refuses what is not a plain color', () => {
    for (const ownColors of ['#000000', [{ name: 'x', color: 'red' }], [{ name: 'x', color: '@primary' }], [null], [{ name: 'x'.repeat(25), color: '#000000' }], Array(7).fill({ color: '#000000' })])
      expect(() => parseThemeSettings({ ownColors })).toThrow(ShopThemeError);
  });
});

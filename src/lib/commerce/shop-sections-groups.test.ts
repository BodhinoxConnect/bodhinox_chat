import { describe, expect, it } from 'vitest';
import { fitSection } from '@/lib/ai/section-writer';
import { sectionsListing } from './shop-listing';
import { readSectionCode, sectionCode } from './shop-section-code';
import {
  blockCopy, blockOrder, blocksUnder, childrenOf, contentMediaIds, emptyContent, groupsOver, isHidden, parseSection, shownBlocks, withNewIds, withoutBlock, type FieldValues,
} from './shop-sections';
import { EMPTY_THEME, ShopThemeError } from './shop-templates';

const M1 = 'media:11111111-1111-4111-8111-111111111111';
const section = (items: FieldValues[], type = 'blocks') => ({ id: 'blk001', type, settings: {}, items });
const itemsOf = (items: FieldValues[]) => parseSection(section(items), 's').items;
const refused = (items: FieldValues[]) => { try { itemsOf(items); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };
const group = (groupId: string, more: FieldValues = {}): FieldValues => ({ kind: 'group', groupId, ...more });
const line = (more: FieldValues = {}): FieldValues => ({ kind: 'line', ...more });

/** A group with a text and a smaller group, and a heading beside it. */
const tree = [group('g1', { flow: 'beside' }), { kind: 'text', text: 'One', inGroup: 'g1' }, { kind: 'heading', text: 'Out' }, group('gab', { inGroup: 'g1' }), line({ inGroup: 'gab' })];

describe('groups of blocks', () => {
  it('are stored as they were given, without their defaults', () => {
    expect(itemsOf(tree)).toEqual(tree);
    expect(itemsOf([group('g1', { flow: 'down', between: 16, wrap: 'yes', minTall: 0, overlay: 40, width: 100 })])).toEqual([group('g1')]);
    expect(itemsOf(itemsOf(tree))).toEqual(tree);
  });
  it('leave a section from before them as it was', () => {
    const before: FieldValues[] = [{ kind: 'heading', col: 2, text: 'Hi', px: 40 }, { kind: 'line', col: 1 }];
    expect(JSON.stringify(itemsOf(before))).toBe('[{"kind":"heading","col":2,"text":"Hi","px":40},{"kind":"line"}]');
    expect(itemsOf([line({ groupId: 'g1', hide: 'no', ownName: ' ', inGroup: null })])).toEqual([line()]);
  });
  it.each<[string, FieldValues[], string]>([
    ['a group without an id', [{ kind: 'group' }], 's.items.0.groupId'], ['an id of another shape', [group('G1')], 's.items.0.groupId'], ['an id that is too long', [group('g123456789')], 's.items.0.groupId'],
    ['an id used twice', [group('g1'), group('g1')], 's.items.1.groupId'], ['a group that is not there', [line({ inGroup: 'g1' })], 's.items.0.inGroup'],
    ['a block that is no group', [line({ groupId: 'g1' }), line({ inGroup: 'g1' })], 's.items.1.inGroup'], ['a group in itself', [group('g1', { inGroup: 'g1' })], 's.items.0.inGroup'],
    ['two groups in each other', [group('g1', { inGroup: 'g2' }), group('g2', { inGroup: 'g1' })], 's.items.0.inGroup'], ['a third level', [...tree, group('g3', { inGroup: 'gab' })], 's.items.5.inGroup'],
    ['markup for an id', [line({ inGroup: '"><script>' })], 's.items.0.inGroup'], ['an unknown value', [group('g1', { flow: 'sideways' })], 's.items.0.flow'], ['a name that is too long', [line({ ownName: 'x'.repeat(41) })], 's.items.0.ownName'],
    ['more than sixty blocks, with those in groups', [group('g1'), ...Array.from({ length: 60 }, () => line({ inGroup: 'g1' }))], 's.items'],
  ])('refuse %s', (_, items, field) => expect(refused(items)).toBe(field));
  it('are only there in a blank section', () => {
    const [item] = parseSection(section([{ question: 'Q', answer: 'A', inGroup: 'g1', hide: 'yes', ownName: 'n' }], 'faq'), 's').items;
    expect(item).toEqual({ question: 'Q', answer: 'A' });
  });
});

describe('own values on phones', () => {
  it('are stored only when they say something, 0 included', () => {
    expect(itemsOf([{ kind: 'text', phoneWidth: 0, phoneAbove: -1, phonePad: -1, phoneCorners: 'same', phoneTextSize: 'same' }])).toEqual([{ kind: 'text' }]);
    const own = { kind: 'text', above: 40, phoneAbove: 0, phonePad: 12, phoneWidth: 80, phoneCorners: 'theme', phoneTextSize: 'small' };
    expect(itemsOf([own])).toEqual([own]);
    expect(itemsOf([group('g1', { phoneWidth: 50, phonePad: 0 })])).toEqual([group('g1', { phoneWidth: 50, phonePad: 0 })]);
  });
  it.each(['phoneWidth', 'phoneAbove', 'phonePad'])('refuse a size out of range in %s', (key) => {
    expect(refused([{ kind: 'text', [key]: 900 }])).toBe(`s.items.0.${key}`);
    expect(refused([{ kind: 'text', [key]: -2 }])).toBe(`s.items.0.${key}`);
  });
  it('are there where the block has the value', () => {
    expect(itemsOf([{ kind: 'line', phoneWidth: 40, phoneAbove: 10 }])).toEqual([{ kind: 'line', phoneWidth: 40 }]);
    expect(refused([{ kind: 'button', phoneCorners: 'oval' }])).toBe('s.items.0.phoneCorners');
  });
});

describe('walking the blocks', () => {
  it('finds what is in a group and around a block', () => {
    expect(childrenOf(tree, null)).toEqual([0, 2]);
    expect(childrenOf(tree, 'g1')).toEqual([1, 3]);
    expect(blocksUnder(tree, 0)).toEqual([1, 3, 4]);
    expect(blocksUnder(tree, 2)).toEqual([]);
    expect(groupsOver(tree, 4)).toEqual([3, 0]);
  });
  it('ends when groups are in each other', () => {
    const circle = [group('g1', { inGroup: 'g2' }), group('g2', { inGroup: 'g1' })];
    expect(blocksUnder(circle, 0)).toEqual([1]);
    expect(isHidden(circle, 0)).toBe(false);
  });
  it('copies a group with everything in it, under new ids', () => {
    const copy = blockCopy(tree, 0);
    expect(copy).toEqual([group('g2', { flow: 'beside' }), { kind: 'text', text: 'One', inGroup: 'g2' }, group('g3', { inGroup: 'g2' }), line({ inGroup: 'g3' })]);
    expect(refused([...tree, ...copy])).toBeNull();
    // A group in a group stays in it.
    expect(blockCopy(tree, 3)).toEqual([group('g2', { inGroup: 'g1' }), line({ inGroup: 'g2' })]);
    expect(withNewIds(tree, [group('g2')]).map((item) => item.groupId)).toEqual(['g3', undefined, undefined, 'g4', undefined]);
  });
  it('takes a group away with everything in it', () => expect(withoutBlock(tree, 0)).toEqual([tree[2]]));
});

describe('the order blocks are drawn in', () => {
  const words = 'These words are long enough to be a summary.';
  it('is that of the list without groups', () => {
    const flat = parseSection({ ...section([line({ col: 2 }), { kind: 'text', text: words, col: 2 }, { kind: 'text', text: `Others. ${words}` }]), settings: { split: 'two' } }, 's');
    expect(blockOrder(flat)).toEqual([0, 1, 2]);
    expect(sectionsListing([flat]).description).toBe(words);
  });
  it('goes by column, and into each group where it stands', () => {
    const late = parseSection({ ...section([{ kind: 'text', text: `Second. ${words}`, col: 2 }, { kind: 'text', text: words, inGroup: 'g1' }, line(), group('g1'), group('g2', { inGroup: 'g1' }), line({ inGroup: 'g2' })]), settings: { split: 'two' } }, 's');
    expect(blockOrder(late)).toEqual([2, 3, 1, 4, 5, 0]);
    expect(sectionsListing([late]).description).toBe(words);
  });
});

describe('hidden and named blocks', () => {
  const items: FieldValues[] = [
    group('g1', { hide: 'yes', image: M1 }), { kind: 'image', image: M1, inGroup: 'g1' }, { kind: 'text', text: 'These words are long enough to be a summary.', inGroup: 'g1' }, { kind: 'heading', text: 'Hi', ownName: 'Top line' },
  ];
  it('are kept, and what is in a hidden group is hidden', () => {
    expect(itemsOf(items)).toEqual(items);
    expect(items.map((_, i) => isHidden(items, i))).toEqual([true, true, true, false]);
    // What products, collections and categories are read for.
    expect(shownBlocks(items)).toEqual([items[3]]);
    expect(itemsOf(shownBlocks([...tree, line({ hide: 'yes', inGroup: 'g1' })]))).toEqual(tree);
  });
  it('show no picture and no words outside the builder', () => {
    const hidden = parseSection(section(items), 's'), shown = parseSection(section(items.map((item) => ({ ...item, hide: null }))), 's');
    expect(contentMediaIds(EMPTY_THEME, { ...emptyContent(), sections: [hidden] })).toEqual([]);
    expect(contentMediaIds(EMPTY_THEME, { ...emptyContent(), sections: [shown] })).toHaveLength(1);
    expect(sectionsListing([hidden])).toEqual({ description: null, image: null });
    expect(sectionsListing([shown]).image).toBe(M1);
  });
  it('go to another shop in their groups, without the name and the pictures', () => {
    const read = readSectionCode(sectionCode('One', parseSection(section(items), 's')))!.section.items;
    expect(read.map(({ groupId, inGroup, hide }) => [groupId, inGroup, hide])).toEqual([['g1', undefined, 'yes'], [undefined, 'g1', undefined], [undefined, 'g1', undefined], [undefined, undefined, undefined]]);
    expect(JSON.stringify(read)).not.toMatch(/Top line|1111/);
  });
});

it('the section writer builds no groups and leaves the owner\'s as they are', () => {
  expect(fitSection({ type: 'blocks', items: [group('g1'), { kind: 'heading', text: 'Hi', inGroup: 'g1', ownName: 'x' }] }, null)!.items).toEqual([{ kind: 'heading', text: 'Hi' }]);
  const own = parseSection(section([group('g1', { flow: 'beside', ownName: 'Mine' }), { kind: 'heading', text: 'Old', inGroup: 'g1' }]), 's');
  const next = fitSection({ items: [{ flow: 'down', groupId: 'g9' }, { text: 'New', inGroup: 'g9' }, group('g2')] }, own)!;
  expect(next.items).toEqual([own.items[0], { kind: 'heading', text: 'New', inGroup: 'g1' }]);
});

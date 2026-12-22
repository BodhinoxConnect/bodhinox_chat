import { expect, it } from 'vitest';

import { icuBranches, icuSignature, icuText, nextIntlParses, rawSignature, tryIcuSignature } from './icu-signature';

const PLURAL = '{count, plural, one {<b># chat</b>} other {# chats for {name}}} today';

it('lists arguments and tags, sorted', () => {
  expect(icuSignature(PLURAL)).toEqual({ args: ['count', 'name'], tags: ['b'] });
  expect(icuSignature("It's '{quoted}'")).toEqual({ args: [], tags: [] });
});

it('lists the options of every plural and select, nested ones too', () => {
  expect(icuBranches(PLURAL)).toEqual({ 'count plural': ['one', 'other'] });
  expect(icuBranches('{who, select, me {{n, plural, =0 {none} other {#}}} other {-}}')).toEqual({ 'n plural': ['=0', 'other'], 'who select': ['me', 'other'] });
  expect(icuBranches('{count, number} chats')).toEqual({});
});

it('gives the words a reader sees, from every branch', () => {
  expect(icuText(PLURAL).split(/\s+/).filter(Boolean)).toEqual(['#', 'chat', '#', 'chats', 'for', 'today']);
  expect(icuText("It''s '{as is}'")).toBe("It's {as is}");
});

it('tells raw strings from messages, as next-intl does', () => {
  for (const raw of ['Value for {{1}}', 'Click <a href="x">here</a>', '{count, plural, one {x}']) {
    expect(tryIcuSignature(raw), raw).toBeNull();
    expect(nextIntlParses(raw), raw).toBe(false);
  }
  expect(nextIntlParses(PLURAL)).toBe(true);
  expect(rawSignature('<b>{{ 1 }}</b> {{name}}')).toEqual({ args: ['{{1}}', '{{name}}'], tags: ['b'] });
});

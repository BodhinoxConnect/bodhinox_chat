// v3.3-a: which words "Suggest keywords" returns (pure counting). comment-keywords.integration.test.ts covers the access
// rules and the reads.
import { expect, it } from 'vitest';
import { suggestKeywords } from './keyword-suggestions';

const said = (texts: (string | null)[], by: (i: number) => { fromId?: string | null; username?: string | null; hidden?: boolean } = (i) => ({ fromId: String(i + 1) })) =>
  texts.map((text, i) => ({ text, fromId: null, username: null, hidden: null, ...by(i) }));
const words = (comments: ReturnType<typeof said>) => suggestKeywords(comments, '900', 'myshop');

it('returns words at least 3 different people used, most used first', () => {
  expect(words(said(['Price?', 'price please', 'PRICE and size', 'size', 'size!', 'the size is nice', 'delivery', 'delivery'])))
    .toEqual(['size', 'price']);
});

it('counts people, not comments, and never the account itself or somebody unknown', () => {
  expect(words(said(['price', 'price', 'price'], () => ({ fromId: '1' })))).toEqual([]);
  expect(words(said(['price', 'price', 'price'], (i) => ({ username: ['Asha', 'asha', 'ravi'][i] })))).toEqual([]);
  expect(words(said(['price', 'price', 'price'], (i) => ({ fromId: ['1', '2', '900'][i] })))).toEqual([]);
  expect(words(said(['price', 'price', 'price'], (i) => (i < 2 ? { fromId: String(i + 1) } : { username: 'MyShop' })))).toEqual([]);
  expect(words(said(['price', 'price', 'price'], (i) => (i < 2 ? { fromId: String(i + 1) } : {})))).toEqual([]);
  expect(words(said([null, null, null]))).toEqual([]);
});

it('leaves out hidden comments, so spam is never suggested', () => {
  expect(words(said(['crypto', 'crypto', 'crypto'], (i) => ({ fromId: String(i + 1), hidden: true })))).toEqual([]);
});

it('drops links, @names, emails, numbers and common words; keeps Hindi words whole', () => {
  const noisy = 'please look at @asha.k https://shop.example/offer me@mail.example 98765 the and कीमत है';
  expect(words(said([noisy, noisy, noisy]))).toEqual(['look', 'कीमत']);
});

it('returns at most 10 words', () => {
  const many = Array.from({ length: 15 }, (_, i) => `word${String.fromCharCode(97 + i)}`).join(' ');
  expect(words(said([many, many, many]))).toHaveLength(10);
});

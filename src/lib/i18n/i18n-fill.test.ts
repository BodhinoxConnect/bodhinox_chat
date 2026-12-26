// scripts/i18n-fill.ts on a ten-string catalogue in a temporary folder.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { runFill } from '../../../scripts/i18n-fill';

const EN = {
  Inbox: { title: 'Inbox', hello: 'Hi {name}, welcome back', help: 'Read the help page first', hours: 'Open 24 hours' },
  Billing: { again: 'Read the help page first', chats: '{n, plural, one {# chat} other {# chats}}', save: 'Save' },
  Fonts: { lora: 'Lora' },
  Flows: { save: 'Save' },
  StarterFlows: { hi: 'Hello, how can we help?' },
};
const GOOD = {
  1: 'ఇన్‌బాక్స్', 2: 'తిరిగి స్వాగతం, {name}', 3: 'ముందు సహాయ పేజీ చదవండి', 4: '24 గంటలు తెరిచి ఉంటుంది',
  5: '{n, plural, one {# చాట్} other {# చాట్‌లు}}', 6: 'సేవ్ చేయండి', 7: '=', 8: 'సేవ్ చేయండి',
};

let root: string;
const file = (path: string) => join(root, path);
const read = (path: string) => JSON.parse(readFileSync(file(path), 'utf8'));
const write = (path: string, value: unknown) => writeFileSync(file(path), typeof value === 'string' ? value : JSON.stringify(value));
const run = (command: string) => runFill(command.split(' '), root);
const answer = (id: string, value: unknown) => write(`.i18n-work/te/${id}.out.json`, value);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'i18n-fill-'));
  mkdirSync(file('messages'));
  write('messages/en.json', EN);
  write('messages/hi.json', { Fonts: { lora: 'Lora' } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('exports what is missing: no keep-English text, a sentence once, a short label per key', () => {
  expect(run('export te')).toEqual({ lines: ['te: 9 strings, 8 items, 1 chunks (001 to 001)'], exit: 0 });
  const { code, chunk, items } = read('.i18n-work/te/001.in.json');
  expect([code, chunk]).toEqual(['te', '001']);
  expect(items[2]).toEqual({ i: 3, key: 'Inbox.help', en: 'Read the help page first' });
  expect(items.map((item: { en: string }) => item.en)).toEqual(['Inbox', EN.Inbox.hello, EN.Inbox.help, EN.Inbox.hours, EN.Billing.chats, 'Save', 'Lora', 'Save']);
  expect(run('export te --scope daily').lines[0]).toBe('te: 4 strings, 4 items, 1 chunks (001 to 001)');
  expect(run('export mr').lines[0]).toContain('9 strings'); // the whole catalogue, as every FULL_INDIC code
});

it('cuts chunks at 120 items and at 6,000 characters', () => {
  write('messages/en.json', { A: Object.fromEntries(Array.from({ length: 250 }, (_, n) => [`k${n}`, `w${n}`])), B: { a: 'a '.repeat(2500), b: 'b '.repeat(2500) } });
  run('export te');
  expect(read('.i18n-work/te/manifest.json').chunks.map((chunk: { items: unknown[] }) => chunk.items.length)).toEqual([120, 120, 11, 1]);
});

it('imports passing items to all their keys, in the order and layout of en.json, with the English for "="', () => {
  run('export te');
  expect(run('check te 001')).toEqual({ lines: ['no answer file yet'], exit: 1 });
  expect(run('status te').lines).toContain('not started (1): 001');
  answer('001', GOOD);
  expect(run('check te 001')).toEqual({ lines: ['ok'], exit: 0 });
  expect(run('status te').lines).toContain('done (1): 001');
  expect(run('export te')).toMatchObject({ exit: 2 }); // answers not imported yet
  expect(run('import te')).toMatchObject({ exit: 0 });
  const expected = {
    Inbox: { title: GOOD[1], hello: GOOD[2], help: GOOD[3], hours: GOOD[4] },
    Billing: { again: GOOD[3], chats: GOOD[5], save: GOOD[6] },
    Fonts: { lora: 'Lora' },
    Flows: { save: GOOD[8] },
  };
  expect(readFileSync(file('messages/te.json'), 'utf8')).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  expect(run('export te').lines[0]).toContain('0 strings, 0 items');
});

it.each([
  ['a dropped placeholder', { 2: 'తిరిగి స్వాగతం' }, '2 placeholders'],
  ['the wrong script', { 6: 'சேமி' }, '6 no-native-letter other-script'],
  ['a native digit', { 4: '౨౪ గంటలు తెరిచి ఉంటుంది' }, '4 native-digits'],
  ['an added link', { 3: 'www.x.com సహాయ పేజీ చదవండి' }, '3 links'],
  ['an over-long label', { 6: 'దయచేసి ఈ మార్పులను సేవ్ చేయండి' }, '6 too-long(max 18)'],
  ['a missing item', { 6: undefined }, '6 missing'],
  ['a value that is not text', { 6: 5 }, '6 not-a-string'],
])('refuses %s, keeps the rest and asks again for that one only', (_name, change, line) => {
  run('export te');
  answer('001', { ...GOOD, ...change });
  expect(run('check te 001')).toEqual({ lines: [line], exit: 1 });
  expect(run('status te').lines).toContain('failed (1): 001');
  expect(run('import te').lines[1]).toBe('to retry: 1 in R01');
  const [item] = read('.i18n-work/te/R01.in.json').items;
  expect(`${line.split(' ')[0]} ${item.why.join(' ')}`).toBe(line);
  expect(read('messages/te.json').Inbox.title).toBe(GOOD[1]);
});

it('refuses a whole chunk whose numbers slipped, or that is not JSON', () => {
  run('export te');
  answer('001', Object.fromEntries(Object.entries(GOOD).map(([i, text]) => [Number(i) - 1, text])));
  expect(run('check te 001').lines).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((i) => `${i} wrong-numbers`));
  answer('001', '{ "1": "ఇ');
  expect(run('check te 001').lines[0]).toBe('1 bad-json');
});

it('allows few "=", apart from texts Hindi keeps in English too', () => {
  run('export te');
  answer('001', { ...GOOD, 1: '=' });
  expect(run('check te 001').exit).toBe(0);
  answer('001', { ...GOOD, 1: '=', 6: '=' });
  expect(run('check te 001').lines).toEqual(['1 too-many-kept', '6 too-many-kept']);
  answer('001', { ...GOOD, 3: '=' });
  expect(run('check te 001').lines).toEqual(['3 english-sentence']);
});

it('stops after two retries and counts what is left', () => {
  run('export te');
  answer('001', { ...GOOD, 6: 'Save' });
  expect(run('import te').exit).toBe(0);
  answer('R01', { 1: 'Save' });
  expect(run('import te').lines[1]).toBe('to retry: 1 in R02');
  answer('R02', { 1: 'Save' });
  expect(run('import te')).toMatchObject({ exit: 1, lines: [expect.any(String), 'to retry: 0', expect.stringContaining('1 of 8 (12.5%)')] });
  expect(read('messages/te.json').Billing.save).toBeUndefined();
});

it('leaves a string alone when its English changed after the export', () => {
  run('export te');
  answer('001', GOOD);
  write('messages/en.json', { ...EN, Flows: { save: 'Keep' } });
  expect(run('import te').lines[0]).toContain('English changed 1');
  expect(read('messages/te.json').Flows).toBeUndefined();
});

it('reports labels with two translations by number, and corrects them through one more chunk', () => {
  run('export te');
  answer('001', { ...GOOD, 8: 'భద్రపరచండి' });
  run('import te');
  expect(run('report te').lines).toEqual(['2: 001:6 | 001:8', 'te: 1 labels with more than one translation']);
  expect(run('export te --keys Flows.save,Inbox').lines).toEqual(['te: 5 items in C01']);
  const { items } = read('.i18n-work/te/C01.in.json');
  expect(items[4]).toEqual({ i: 5, key: 'Flows.save', en: 'Save', now: 'భద్రపరచండి' });
  answer('C01', { 5: GOOD[6] });
  expect(run('check te C01').lines).toEqual(['ok']);
  run('import te');
  expect(run('report te').lines).toEqual(['te: 0 labels with more than one translation']);
  expect(read('messages/te.json').Inbox.title).toBe(GOOD[1]);
});

it('exports again what changed in English since a commit', () => {
  run('export te');
  answer('001', GOOD);
  run('import te');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', 'messages/en.json');
  git('commit', '-qm', 'one');
  write('messages/en.json', { ...EN, Flows: { save: 'Keep' } });
  expect(run('export te --since HEAD').lines[0]).toContain('1 strings');
  expect(run('export te --since --output=x').exit).toBe(2);
});

it('prune drops texts English no longer has, keeps back, or changed the placeholders of', () => {
  write('messages/te.json', { Inbox: { title: GOOD[1], hello: GOOD[2], gone: 'పోయింది' }, StarterFlows: { hi: 'నమస్కారం' }, Billing: { chats: '{n} చాట్‌లు' } });
  expect(run('prune')).toEqual({ lines: ['te: removed 3 of 5'], exit: 0 });
  expect(read('messages/te.json')).toEqual({ Inbox: { title: GOOD[1], hello: GOOD[2] } });
});

it('prune drops a text that fails a check after a wording-only edit, and keeps the rest and the English kept on purpose', () => {
  write('messages/en.json', { ...EN, Billing: { ...EN.Billing, save: 'Send on WhatsApp' }, Inbox: { ...EN.Inbox, hours: 'Open\n24 hours', help: 'Read the help page now' } });
  write('messages/te.json', { Inbox: { title: GOOD[1], help: GOOD[3], hours: GOOD[4] }, Billing: { save: GOOD[6] }, Fonts: { lora: 'Lora' } });
  expect(run('prune')).toEqual({ lines: ['te: removed 2 of 5'], exit: 0 });
  expect(read('messages/te.json')).toEqual({ Inbox: { title: GOOD[1], help: GOOD[3] }, Fonts: { lora: 'Lora' } });
});

it('takes only the eight codes and known commands, and writes nothing otherwise', () => {
  for (const command of ['export hi', 'export ../x', 'import en', 'check te ../../x', 'export te --scope most', 'nonsense te', 'export', 'prune te']) {
    expect(run(command).exit, command).toBe(2);
  }
  expect(existsSync(file('.i18n-work'))).toBe(false);
});

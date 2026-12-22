// How much of messages/en.json another language translates.
//   npm run i18n:coverage -- <locale> [--check]
// Prints the count per top-level namespace and for the daily screens (PART1_HI in src/lib/i18n/coverage.ts).
// --check exits 1 when the file has a key English does not, or a string is missing: for Hindi, Telugu, Tamil, Kannada and
// Malayalam any string outside HI_KEEP_ENGLISH, for the other extra languages one of the daily screens. The nine Indian
// languages may not translate a key under HI_KEEP_ENGLISH either.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ALL_LOCALES, DAILY_INDIC, FULL_INDIC } from '../src/lib/i18n/locales';
import { coverage, extraKeys, HI_KEEP_ENGLISH, keysUnder, PART1_HI, type Coverage } from '../src/lib/i18n/coverage';

const args = process.argv.slice(2);
const locale = args.find((arg) => !arg.startsWith('--')) ?? '';
const file = (code: string) => join(__dirname, '..', 'messages', `${code}.json`);
if (!(ALL_LOCALES as readonly string[]).includes(locale) || !existsSync(file(locale))) {
  console.error('usage: npm run i18n:coverage -- <locale with a messages file> [--check]');
  process.exit(2);
}
const isComplete = ['hi', ...FULL_INDIC].includes(locale);
const read = (code: string) => JSON.parse(readFileSync(file(code), 'utf8')) as Record<string, unknown>;
const en = read('en');
const own = read(locale);

const line = ({ prefix, done, total }: Coverage) => `${prefix.padEnd(32)} ${done}/${total} (${total ? Math.floor((done / total) * 100) : 100}%)`;
const sum = (prefix: string, parts: Coverage[]): Coverage => ({
  prefix, done: parts.reduce((n, p) => n + p.done, 0), total: parts.reduce((n, p) => n + p.total, 0), missing: parts.flatMap((p) => p.missing),
});

const all = coverage(en, own, Object.keys(en));
for (const part of all) console.log(line(part));
const part1 = sum('Part 1 (daily screens)', coverage(en, own, PART1_HI, HI_KEEP_ENGLISH));
// A complete language has everything, apart from the text that stays in English on purpose.
const whole = sum('Whole catalogue (without keep-English)', isComplete ? coverage(en, own, Object.keys(en), HI_KEEP_ENGLISH) : []);
const extra = extraKeys(en, own);
const kept = isComplete || (DAILY_INDIC as readonly string[]).includes(locale) ? keysUnder(own, HI_KEEP_ENGLISH) : [];
console.log(`\n${line(sum('Whole catalogue', all))}\n${line(part1)}${isComplete ? `\n${line(whole)}` : ''}`);
const missing = isComplete ? whole.missing : part1.missing;
if (missing.length) console.log(`\nMissing${isComplete ? '' : ' in part 1'}:\n${missing.join('\n')}`);
if (extra.length) console.log(`\nNot in en.json:\n${extra.join('\n')}`);
if (kept.length) console.log(`\nMust stay in English:\n${kept.join('\n')}`);
if (args.includes('--check') && [missing, extra, kept].some((list) => list.length)) process.exit(1);

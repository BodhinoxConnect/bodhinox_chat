// How much of messages/en.json another language translates.
//   npm run i18n:coverage -- <locale> [--check]
// Prints the count per top-level namespace and for the part 1 (daily screens) and part 2 lists (src/lib/i18n/coverage.ts).
// --check exits 1 when a part 1 string is missing (for Hindi also part 2), the file has a key English does not, or
// hi.json translates text that must stay in English (HI_KEEP_ENGLISH).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ALL_LOCALES } from '../src/lib/i18n/locales';
import { coverage, extraKeys, HI_KEEP_ENGLISH, keysUnder, PART1_HI, PART2_HI, type Coverage } from '../src/lib/i18n/coverage';

const args = process.argv.slice(2);
const locale = args.find((arg) => !arg.startsWith('--')) ?? '';
const file = (code: string) => join(__dirname, '..', 'messages', `${code}.json`);
if (!(ALL_LOCALES as readonly string[]).includes(locale) || !existsSync(file(locale))) {
  console.error('usage: npm run i18n:coverage -- <locale with a messages file> [--check]');
  process.exit(2);
}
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
// Only Hindi has part 2 so far.
const part2 = sum('Part 2 (campaigns to bookings)', locale === 'hi' ? coverage(en, own, PART2_HI, HI_KEEP_ENGLISH) : []);
const extra = extraKeys(en, own);
const kept = locale === 'hi' ? keysUnder(own, HI_KEEP_ENGLISH) : [];
console.log(`\n${line(sum('Whole catalogue', all))}\n${line(part1)}${locale === 'hi' ? `\n${line(part2)}` : ''}`);
if (part1.missing.length) console.log(`\nMissing in part 1:\n${part1.missing.join('\n')}`);
if (part2.missing.length) console.log(`\nMissing in part 2:\n${part2.missing.join('\n')}`);
if (extra.length) console.log(`\nNot in en.json:\n${extra.join('\n')}`);
if (kept.length) console.log(`\nMust stay in English:\n${kept.join('\n')}`);
if (args.includes('--check') && [part1.missing, part2.missing, extra, kept].some((list) => list.length)) process.exit(1);

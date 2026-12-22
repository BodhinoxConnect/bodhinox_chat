// Fills messages/<code>.json for the eight Indian languages through small numbered chunks that agents translate.
// It writes only messages/<code>.json and the git-ignored folder .i18n-work/<code>/, and never prints a text.
//   npm run i18n:fill -- export <code> [--scope daily|all] [--since <git ref>]   cut what is missing into NNN.in.json
//   npm run i18n:fill -- export <code> --keys <key,key>                          a correction chunk (C01) for these keys or namespaces; answer only what changes
//   npm run i18n:fill -- check <code> <NNN>                                      `ok`, or one line per failed item
//   npm run i18n:fill -- status <code>                                           chunks done, failed and not started
//   npm run i18n:fill -- import <code>                                           passing items into the catalogue, the rest into R01...
//   npm run i18n:fill -- report <code>                                           short labels with more than one translation
//   npm run i18n:fill -- prune                                                   drop texts that no longer fit the English, after an edit to en.json
// NNN.in.json is { code, chunk, items: [{ i, key, en }] }. The answer NNN.out.json is { "1": "...", "2": "..." }, keyed by `i`;
// "=" keeps the English (a brand name, a code): import writes the English text, so the string counts as done. docs/i18n/README.md explains the whole run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { HI_KEEP_ENGLISH, keysUnder, leaves, PART1_HI } from '../src/lib/i18n/coverage';
import { DAILY_INDIC, FULL_INDIC } from '../src/lib/i18n/locales';
import { checkTranslation, hasWord, isSentence, maxLength, type IndicLocale } from '../src/lib/i18n/script-check';

const CODES: readonly IndicLocale[] = [...FULL_INDIC, ...DAILY_INDIC];
const MAX_ITEMS = 120;
const MAX_CHARS = 6_000;
/** English texts of this many words mean the same everywhere, so they are translated once. A shorter label can mean two things. */
const SHARED_WORDS = 4;
const RETRY_ROUNDS = 2;
const CHUNK_ID = /^(?:\d{3}|[RC]\d{2,3})$/;
const CHUNK_FILE = /^(?:\d{3}|[RC]\d{2,3})\.(?:in|out)\.json$/;

type Tree = { [key: string]: string | Tree };
type Texts = Map<string, string>;
interface Item { i: number; keys: string[]; hash: string }
/** round: 0 first pass, then the retry round. done: imported. */
interface Chunk { id: string; round: number; done: boolean; items: Item[] }
/** left: one key of each item that still failed after the last retry. */
interface Manifest { code: IndicLocale; chunks: Chunk[]; left: string[] }
interface Draft { keys: string[]; en: string; now?: string; why?: string[] }
interface Answers { passed: Map<Item, string>; kept: Item[]; stale: Item[]; failed: Map<Item, string[]> }

class UsageError extends Error {}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);
const words = (text: string) => text.trim().split(/\s+/).length;
const catalogueFile = (root: string, code: string) => join(root, 'messages', `${code}.json`);
const workDir = (root: string, code: string) => join(root, '.i18n-work', code);

function readTree(root: string, code: string): Tree {
  const file = catalogueFile(root, code);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}
const readTexts = (root: string, code: string) => leaves(readTree(root, code)) as Texts;

/** The catalogue file of `code`: the layout and key order of en.json, holding only the keys of `own`. */
function writeCatalogue(root: string, code: IndicLocale, own: Texts): void {
  const pick = (node: Tree, path: string): Tree => {
    const out: Tree = {};
    for (const [key, value] of Object.entries(node)) {
      const at = path ? `${path}.${key}` : key;
      if (typeof value !== 'string') {
        const child = pick(value, at);
        if (Object.keys(child).length) out[key] = child;
      } else if (own.has(at)) out[key] = own.get(at)!;
    }
    return out;
  };
  writeFileSync(catalogueFile(root, code), json(pick(readTree(root, 'en'), '')));
}

function readManifest(root: string, code: IndicLocale): Manifest | null {
  const file = join(workDir(root, code), 'manifest.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}
function needManifest(root: string, code: IndicLocale): Manifest {
  const manifest = readManifest(root, code);
  if (!manifest) throw new UsageError(`no chunks for ${code}: run export first`);
  return manifest;
}
const writeManifest = (root: string, manifest: Manifest) => writeFileSync(join(workDir(root, manifest.code), 'manifest.json'), json(manifest));
const answerFile = (root: string, code: string, id: string) => join(workDir(root, code), `${id}.out.json`);

/** Cuts drafts into chunk files and adds them to the manifest, numbered 001 or R01 / C01 after those already there. */
function addChunks(root: string, manifest: Manifest, drafts: Draft[], letter: '' | 'R' | 'C', round: number): string[] {
  const groups: Draft[][] = [];
  let chars = Infinity;
  for (const draft of drafts) {
    if (chars + draft.en.length > MAX_CHARS || groups[groups.length - 1].length >= MAX_ITEMS) {
      groups.push([]);
      chars = 0;
    }
    groups[groups.length - 1].push(draft);
    chars += draft.en.length;
  }
  const before = manifest.chunks.filter((chunk) => (letter ? chunk.id.startsWith(letter) : /^\d/.test(chunk.id))).length;
  return groups.map((group, n) => {
    const id = letter + String(before + n + 1).padStart(letter ? 2 : 3, '0');
    manifest.chunks.push({ id, round, done: false, items: group.map((draft, k) => ({ i: k + 1, keys: draft.keys, hash: hash(draft.en) })) });
    writeFileSync(join(workDir(root, manifest.code), `${id}.in.json`), json({
      code: manifest.code, chunk: id, items: group.map(({ keys, en, now, why }, k) => ({ i: k + 1, key: keys[0], en, ...(now && { now }), ...(why && { why }) })),
    }));
    return id;
  });
}

function englishAt(root: string, ref: string): Texts {
  if (!/^\w[\w./~^-]*$/.test(ref)) throw new UsageError('--since takes a commit, tag or branch');
  return leaves(JSON.parse(execFileSync('git', ['show', `${ref}:messages/en.json`], { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 26 }))) as Texts;
}

function exportChunks(root: string, code: IndicLocale, options: { scope: string; since?: string; keys?: string[] }): string[] {
  const tree = readTree(root, 'en');
  const en = leaves(tree) as Texts;
  const own = readTexts(root, code);
  const keepEnglish = new Set(keysUnder(tree, HI_KEEP_ENGLISH));
  mkdirSync(workDir(root, code), { recursive: true });
  const old = readManifest(root, code);

  if (options.keys) {
    const keys = keysUnder(tree, options.keys).filter((key) => !keepEnglish.has(key));
    if (!keys.length) throw new UsageError('no such key to translate');
    const manifest = old ?? { code, chunks: [], left: [] };
    const ids = addChunks(root, manifest, keys.map((key) => ({ keys: [key], en: en.get(key)!, now: own.get(key) })), 'C', 1);
    writeManifest(root, manifest);
    return [`${code}: ${keys.length} items in ${ids.join(' ')}`];
  }

  if (old?.chunks.some((chunk) => !chunk.done && existsSync(answerFile(root, code, chunk.id)))) {
    throw new UsageError(`${code} has answers that are not imported yet: run import first`);
  }
  for (const file of readdirSync(workDir(root, code))) if (CHUNK_FILE.test(file)) rmSync(join(workDir(root, code), file));

  const before = options.since ? englishAt(root, options.since) : null;
  const changed = (key: string) => before !== null && before.has(key) && before.get(key) !== en.get(key);
  const inScope = options.scope === 'daily' ? new Set(keysUnder(tree, PART1_HI)) : null;
  const drafts = new Map<string, Draft>();
  let strings = 0;
  for (const [key, text] of en) {
    if (keepEnglish.has(key) || (inScope && !inScope.has(key)) || (own.has(key) && !changed(key))) continue;
    strings++;
    const id = words(text) >= SHARED_WORDS ? `text ${text}` : `key ${key}`;
    const draft = drafts.get(id);
    if (draft) draft.keys.push(key);
    else drafts.set(id, { keys: [key], en: text });
  }
  const manifest: Manifest = { code, chunks: [], left: [] };
  const ids = addChunks(root, manifest, [...drafts.values()], '', 0);
  writeManifest(root, manifest);
  return [`${code}: ${strings} strings, ${drafts.size} items, ${ids.length} chunks${ids.length ? ` (${ids[0]} to ${ids[ids.length - 1]})` : ''}`];
}

/** Every item of a chunk against its answer; null when nobody has answered yet. */
function readAnswers(root: string, code: IndicLocale, chunk: Chunk, en: Texts, hi: Texts): Answers | null {
  const file = answerFile(root, code, chunk.id);
  if (!existsSync(file)) return null;
  const result: Answers = { passed: new Map(), kept: [], stale: [], failed: new Map() };
  const refuseAll = (reason: string) => {
    for (const item of chunk.items) result.failed.set(item, [reason]);
    return result;
  };
  let answers: Record<string, unknown>;
  try {
    answers = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return refuseAll('bad-json');
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return refuseAll('bad-json');
  // A number the chunk does not have means the numbering slipped, so no answer can be trusted.
  const numbers = new Set(chunk.items.map((item) => String(item.i)));
  if (Object.keys(answers).some((i) => !numbers.has(i))) return refuseAll('wrong-numbers');

  let keptByChoice: Item[] = [];
  for (const item of chunk.items) {
    // The English as it is now, not as the chunk file says: a merge may have changed it since.
    const key = item.keys.find((k) => en.has(k) && hash(en.get(k)!) === item.hash);
    const text = answers[item.i];
    if (!key) result.stale.push(item);
    else if (text === undefined) {
      // In a correction chunk an item without an answer stays as it is.
      if (!chunk.id.startsWith('C')) result.failed.set(item, ['missing']);
    } else if (typeof text !== 'string') result.failed.set(item, ['not-a-string']);
    else if (text.trim() === '=') {
      // Hindi keeping the same English is proof enough that it is a name or a code.
      const byChoice = hi.get(key) !== en.get(key);
      if (byChoice && isSentence(en.get(key)!)) {
        result.failed.set(item, ['english-sentence']);
        continue;
      }
      result.kept.push(item);
      if (byChoice && hasWord(en.get(key)!)) keptByChoice.push(item);
    } else {
      const reasons = checkTranslation(code, en.get(key)!, text);
      if (reasons.length) result.failed.set(item, reasons.map((reason) => (reason === 'too-long' ? `too-long(max ${maxLength(en.get(key)!)})` : reason)));
      else result.passed.set(item, text);
    }
  }
  // "=" is for brand names and codes: at most 3% of a chunk, not counting texts Hindi keeps in English too.
  if (keptByChoice.length <= Math.max(1, Math.floor(chunk.items.length * 0.03))) keptByChoice = [];
  for (const item of keptByChoice) result.failed.set(item, ['too-many-kept']);
  result.kept = result.kept.filter((item) => !result.failed.has(item));
  return result;
}

function checkChunk(root: string, code: IndicLocale, id: string): { lines: string[]; exit: number } {
  const chunk = CHUNK_ID.test(id) && needManifest(root, code).chunks.find((c) => c.id === id);
  if (!chunk) throw new UsageError('no such chunk');
  const answers = readAnswers(root, code, chunk, readTexts(root, 'en'), readTexts(root, 'hi'));
  if (!answers) return { lines: ['no answer file yet'], exit: 1 };
  const failed = [...answers.failed].sort(([a], [b]) => a.i - b.i);
  return failed.length ? { lines: failed.map(([item, reasons]) => `${item.i} ${reasons.join(' ')}`), exit: 1 } : { lines: ['ok'], exit: 0 };
}

function status(root: string, code: IndicLocale): string[] {
  const { chunks } = needManifest(root, code);
  const [en, hi] = [readTexts(root, 'en'), readTexts(root, 'hi')];
  const lists: Record<'done' | 'failed' | 'not started', string[]> = { done: [], failed: [], 'not started': [] };
  for (const chunk of chunks) {
    const answers = chunk.done ? null : readAnswers(root, code, chunk, en, hi);
    lists[chunk.done || answers?.failed.size === 0 ? 'done' : answers ? 'failed' : 'not started'].push(chunk.id);
  }
  return [
    `${code}: ${chunks.length} chunks, ${chunks.filter((chunk) => chunk.done).length} imported`,
    ...Object.entries(lists).map(([name, ids]) => `${name} (${ids.length}): ${ids.join(' ') || '-'}`),
  ];
}

function importChunks(root: string, code: IndicLocale): { lines: string[]; exit: number } {
  const manifest = needManifest(root, code);
  const [en, hi, own] = [readTexts(root, 'en'), readTexts(root, 'hi'), readTexts(root, code)];
  const retry = new Map<number, Draft[]>();
  let [items, strings, kept, stale, waiting] = [0, 0, 0, 0, 0];
  for (const chunk of manifest.chunks) {
    if (chunk.done) continue;
    const answers = readAnswers(root, code, chunk, en, hi);
    if (!answers) {
      waiting++;
      continue;
    }
    // A key whose English changed since the export keeps what it has; the next export takes it.
    const current = (item: Item) => item.keys.filter((key) => en.has(key) && hash(en.get(key)!) === item.hash);
    for (const [item, text] of answers.passed) {
      items++;
      for (const key of current(item)) {
        own.set(key, text);
        strings++;
      }
    }
    for (const item of answers.kept) for (const key of current(item)) own.set(key, en.get(key)!);
    kept += answers.kept.length;
    stale += answers.stale.length;
    for (const [item, why] of answers.failed) {
      const keys = current(item);
      if (!keys.length) stale++;
      else if (chunk.round >= RETRY_ROUNDS) manifest.left.push(keys[0]);
      else retry.set(chunk.round + 1, [...(retry.get(chunk.round + 1) ?? []), { keys, en: en.get(keys[0])!, why }]);
    }
    chunk.done = true;
  }
  writeCatalogue(root, code, own);
  const again = [...retry].flatMap(([round, drafts]) => addChunks(root, manifest, drafts, 'R', round));
  manifest.left = [...new Set(manifest.left)].filter((key) => !own.has(key));
  writeManifest(root, manifest);

  const total = manifest.chunks.reduce((n, chunk) => n + (chunk.round === 0 ? chunk.items.length : 0), 0);
  const share = total ? manifest.left.length / total : 0;
  return {
    lines: [
      `${code}: wrote ${items} items (${strings} strings), kept in English ${kept}, English changed ${stale}, chunks without an answer ${waiting}`,
      `to retry: ${[...retry.values()].flat().length}${again.length ? ` in ${again.join(' ')}` : ''}`,
      `left in English after ${RETRY_ROUNDS} retries: ${manifest.left.length} of ${total} (${(share * 100).toFixed(1)}%)${share > 0.01 ? ': over 1%, the language fails' : ''}`,
    ],
    exit: share > 0.01 ? 1 : 0,
  };
}

/** English labels of three words or fewer with more than one translation: `chunk:item` numbers, the translations split by `|`. */
function report(root: string, code: IndicLocale): string[] {
  const own = readTexts(root, code);
  const place = new Map<string, string>();
  for (const chunk of readManifest(root, code)?.chunks ?? []) {
    for (const item of chunk.items) for (const key of item.keys) if (!place.has(key)) place.set(key, `${chunk.id}:${item.i}`);
  }
  const labels = new Map<string, Map<string, string[]>>();
  for (const [key, text] of readTexts(root, 'en')) {
    const translation = own.get(key);
    if (translation === undefined || words(text) > 3) continue;
    const byText = labels.get(text) ?? new Map<string, string[]>();
    labels.set(text, byText.set(translation, [...(byText.get(translation) ?? []), place.get(key) ?? key]));
  }
  const several = [...labels.values()].filter((byText) => byText.size > 1);
  return [
    ...several.map((byText) => `${byText.size}: ${[...byText.values()].map((places) => places.join(' ')).join(' | ')}`),
    `${code}: ${several.length} labels with more than one translation`,
  ];
}

/** Drops what src/i18n/messages.test.ts would refuse after an English edit; those texts show in English until the catch-up. */
function prune(root: string): string[] {
  const tree = readTree(root, 'en');
  const en = leaves(tree) as Texts;
  const hi = readTexts(root, 'hi');
  const keepEnglish = new Set(keysUnder(tree, HI_KEEP_ENGLISH));
  // The same rule as the test: an English copy stays for a name or a code, or where Hindi keeps the same one.
  const fits = (code: IndicLocale, key: string, source: string, text: string) =>
    text === source ? !isSentence(source) || hi.get(key) === source : !checkTranslation(code, source, text).length;
  return CODES.filter((code) => existsSync(catalogueFile(root, code))).map((code) => {
    const own = readTexts(root, code);
    const before = own.size;
    for (const [key, text] of own) {
      const source = en.get(key);
      if (source === undefined || keepEnglish.has(key) || !fits(code, key, source, text)) own.delete(key);
    }
    if (own.size < before) writeCatalogue(root, code, own);
    return `${code}: removed ${before - own.size} of ${before}`;
  });
}

const USAGE = `usage: npm run i18n:fill -- export <code> [--scope daily|all] [--since <git ref>] | export <code> --keys <key,key>
       | check <code> <chunk> | status <code> | import <code> | report <code> | prune      (codes: ${CODES.join(' ')})`;

/** Runs one command. `root` is the repository, or a fixture in the tests. */
export function runFill(args: string[], root: string): { lines: string[]; exit: number } {
  const ok = (lines: string[]) => ({ lines, exit: 0 });
  try {
    const plain: string[] = [];
    const flags: Record<string, string> = {};
    for (let n = 0; n < args.length; n++) {
      if (!args[n].startsWith('--')) plain.push(args[n]);
      else if (['--scope', '--since', '--keys'].includes(args[n]) && args[n + 1]) flags[args[n].slice(2)] = args[++n];
      else throw new UsageError(USAGE);
    }
    const [command, name, id] = plain;
    if (command === 'prune' && plain.length === 1) return ok(prune(root));
    // The code comes from this fixed list before any path is built from it.
    const code = CODES.find((known) => known === name);
    if (!code || plain.length !== (command === 'check' ? 3 : 2) || (command !== 'export' && Object.keys(flags).length)) throw new UsageError(USAGE);
    if (command === 'export') {
      const scope = flags.scope ?? ((DAILY_INDIC as readonly string[]).includes(code) ? 'daily' : 'all');
      if (scope !== 'daily' && scope !== 'all') throw new UsageError(USAGE);
      return ok(exportChunks(root, code, { scope, since: flags.since, keys: flags.keys?.split(',').map((key) => key.trim()).filter(Boolean) }));
    }
    if (command === 'check') return checkChunk(root, code, id);
    if (command === 'status') return ok(status(root, code));
    if (command === 'import') return importChunks(root, code);
    if (command === 'report') return ok(report(root, code));
    throw new UsageError(USAGE);
  } catch (error) {
    if (error instanceof UsageError) return { lines: [error.message], exit: 2 };
    throw error;
  }
}

if (/i18n-fill(\.ts)?$/.test(process.argv[1] ?? '')) {
  const { lines, exit } = runFill(process.argv.slice(2), join(__dirname, '..'));
  console.log(lines.join('\n'));
  process.exitCode = exit;
}

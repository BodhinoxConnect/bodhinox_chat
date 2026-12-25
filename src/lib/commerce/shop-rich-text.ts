/**
 * Marked text in the shop's sections: **bold**, _italic_, [words](link), and lines that start with "- " or "1. " as lists. It is stored
 * as the plain text it is; this file reads it into pieces that React draws, so no HTML is ever stored or inserted. A mark that does not
 * close, or a link the shop would refuse, is just text. Client-safe.
 */
import { parseLink } from './shop-sections';

export interface RichPiece { text: string; bold?: true; italic?: true; link?: string }
export interface RichBlock { kind: 'p' | 'ul' | 'ol'; lines: RichPiece[][]; /** A numbered list's first number, when it is not 1. */ start?: number }

// Bold, a link, then italic (only around whole words, so snake_case stays as it is).
const MARK = /\*\*(?=\S)([^\n]+?)(?<=\S)\*\*|\[([^\]\n]{1,300})\]\(([^()\s]{1,500})\)|(?<![\p{L}\p{N}_])_(?=\S)([^\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/u;

function pieces(text: string, look: Omit<RichPiece, 'text'> = {}): RichPiece[] {
  const out: RichPiece[] = [];
  let rest = text;
  while (rest) {
    const m = MARK.exec(rest);
    if (!m) { out.push({ ...look, text: rest }); break; }
    if (m.index) out.push({ ...look, text: rest.slice(0, m.index) });
    if (m[1] !== undefined) out.push(...pieces(m[1], { ...look, bold: true }));
    else if (m[4] !== undefined) out.push(...pieces(m[4], { ...look, italic: true }));
    else {
      const link = look.link ? null : linkOf(m[3]);
      out.push(...(link ? pieces(m[2], { ...look, link }) : [{ ...look, text: m[0] }]));
    }
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

function linkOf(value: string): string | null {
  try { return parseLink(value, 'link'); } catch { return null; }
}

const LIST = { ul: /^[-•]() +(.+)$/, ol: /^(\d{1,2})[.)] +(.+)$/ } as const;

/** The paragraphs and lists of a marked text. Lines that follow each other stay together in one paragraph. */
export function parseRichText(text: string): RichBlock[] {
  const out: RichBlock[] = [];
  let open = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) { open = false; continue; }
    const kind = LIST.ul.test(line) ? 'ul' : LIST.ol.test(line) ? 'ol' : 'p';
    const [, number, words] = kind === 'p' ? ['', '', line] : LIST[kind].exec(line)!;
    const last = out.at(-1);
    if (open && last?.kind === kind) last.lines.push(pieces(words));
    else out.push({ kind, lines: [pieces(words)], ...(number && number !== '1' && { start: Number(number) }) });
    open = true;
  }
  return out;
}

/** A marked text cut to `max` characters, without half a link or an open bold at the end. */
export function cutRich(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max).replace(/\[[^\]\n]*(?:\]\([^)\s]*)?$/, '').replace(/\*$/, (star) => (text.slice(0, max).endsWith('**') ? star : ''));
  const last = cut.slice(cut.lastIndexOf('\n') + 1);
  const open = (last.match(/\*\*/g)?.length ?? 0) % 2 ? cut.lastIndexOf('**') : -1;
  return (open < 0 ? cut : cut.slice(0, open) + cut.slice(open + 2)).trimEnd();
}

/** The same words without any marks, for a summary or a search result. */
export const plainOfRich = (text: string): string => parseRichText(text).map((b) => b.lines.map((l) => l.map((p) => p.text).join('')).join(' ')).join(' ');

const MARKS = { link: (words: string, link: string) => `[${words.replace(/[[\]]/g, '')}](${link.replace(/\(/g, '%28').replace(/\)/g, '%29')})`, bold: (words: string) => `**${words}**`, italic: (words: string) => `_${words}_` };
const LETTER = /[\p{L}\p{N}_]/u;

/** A line of pieces back as marked text: neighbours with the same look share one pair of marks, and spaces stay outside it. */
export function markPieces(line: RichPiece[], looks: readonly ('link' | 'bold' | 'italic')[] = ['link', 'bold', 'italic']): string {
  const [look, ...rest] = looks;
  if (!look) return line.map((piece) => piece.text).join('');
  let out = '';
  for (let i = 0, end = 0; i < line.length; i = end) {
    const value = line[i][look];
    while (end < line.length && line[end][look] === value) end++;
    const inner = markPieces(line.slice(i, end), rest);
    const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
    // Italic reads back only around whole words.
    const inWord = look === 'italic' && ((!before && LETTER.test(out.slice(-1))) || (!after && LETTER.test(line[end]?.text[0] ?? '')));
    out += value && words && !inWord ? `${before}${MARKS[look](words, value as string)}${after}` : inner;
  }
  return out;
}

/** Blocks back as marked text. */
export const writeRichText = (blocks: RichBlock[]): string => blocks
  .map((b) => b.lines.map((line, i) => `${b.kind === 'ul' ? '- ' : b.kind === 'ol' ? `${(b.start ?? 1) + i}. ` : ''}${markPieces(line)}`.trimEnd()).join('\n'))
  .join('\n\n').replace(/\n{3,}/g, '\n\n').trim();

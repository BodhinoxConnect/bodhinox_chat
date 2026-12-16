/**
 * The owner's own CSS for one section, for people who know CSS. One small strict parser reads it on saving, where anything it does not know is
 * refused with its line, and again on drawing, where that is left out. What is drawn is put together from the parts that were read (numbers,
 * listed words, listed functions), never from the typed text, and only ever for things inside the section.
 * No imports, so it can be run by itself.
 */

/** The longest text that is kept. */
export const OWN_CSS_MAX = 2000;

export type CssTarget = 'section' | 'heading' | 'h1' | 'h2' | 'h3' | 'text' | 'button' | 'picture' | 'link';
export interface CssRule { /** Only on phones, or only on wide screens: the width of the shop's own frame. */ at?: 'phone' | 'wide'; of: CssTarget; hover: boolean; set: [property: string, value: string][] }
/** Why a line is refused: `long` the whole text, `sign` a character, `open` a comment or bracket that is not closed, `target` a property or `:hover` that is not for that name, `form` something that is not `name: value;`. */
export type CssProblemCode = 'target' | 'long' | 'sign' | 'open' | 'form' | 'at' | 'selector' | 'property' | 'value';
export interface CssProblem { line: number; code: CssProblemCode; word: string; /** For `value` the property, for `target` the name. */ of?: string }

// ---------------------------------------------------------------------------------------------------------------- Selectors

/** What stays as the shop has it: product cards, prices and the shop's own small print (data-shop-line), the search field with its list, and the card of a lookbook. */
const KEPT = ':is([data-product-card],[data-shop-line],[role=search],[class*=shadow-xl])';
const OUT = `:not(${KEPT},${KEPT} *)`;
/** What can be named, and the things of the shop each stands for. Written unquoted: nothing in what is drawn needs a quote, `<`, `>` or `&`. */
const TARGETS: Record<CssTarget, string> = {
  section: '', heading: ` :is(h1,h2,h3)${OUT}`, h1: ` h1${OUT}`, h2: ` h2${OUT}`, h3: ` h3${OUT}`, text: ` :is(p,[data-rich] li,[data-field] li)${OUT}`, picture: ` img${OUT}`,
  // A label has the form of a button, and a link that is drawn as a button is one.
  button: ` [class*=shop-button-radius][class*=font-semibold]:not([class*=inline-block])${OUT}`, link: ` a:not([class*=shop-button-radius])${OUT}`,
};
const NAMES: ReadonlyMap<string, CssTarget> = new Map<string, CssTarget>([
  ...(Object.keys(TARGETS) as CssTarget[]).map((name): [string, CssTarget] => [name, name]), ['p', 'text'], ['img', 'picture'], ['a', 'link'],
]);
/** The two widths, without their spaces. The shop's own line between phones and wide screens. */
const WIDTHS: ReadonlyMap<string, 'phone' | 'wide'> = new Map([['@media(max-width:767px)', 'phone'], ['@media(min-width:768px)', 'wide']]);
const CONTAINER = { phone: '@container (max-width:47.99rem)', wide: '@container (min-width:48rem)' };

// ---------------------------------------------------------------------------------------------------------------- Values

type Token = { t: 'num'; n: number; unit: string } | { t: 'hex' | 'word'; v: string } | { t: 'fn'; v: string; args: Token[][] } | { t: ',' | '/' };
type Reader = (tokens: Token[]) => string | null;

const isDigit = (c: string) => c >= '0' && c <= '9';
const isLetter = (c: string) => c >= 'a' && c <= 'z';

/** A value as its parts; null when something in it is not one of them. `text` is lower case. Functions hold lists of parts between commas. */
function tokens(text: string): Token[] | null {
  let i = 0;
  const read = (depth: number): Token[] | null => {
    const out: Token[] = [];
    while (i < text.length) {
      const c = text[i], next = text[i + 1] ?? '';
      if (c === ' ') { i++; continue; }
      if (c === ')') return depth ? out : null;
      if (c === ',' || c === '/') { out.push({ t: c }); i++; continue; }
      if (c === '#') {
        let end = i + 1;
        while (end < text.length && (isDigit(text[end]) || (text[end] >= 'a' && text[end] <= 'f'))) end++;
        if (![3, 4, 6, 8].includes(end - i - 1)) return null;
        out.push({ t: 'hex', v: text.slice(i, end) });
        i = end;
      } else if (isDigit(c) || (c === '.' && isDigit(next)) || ((c === '-' || c === '+') && (isDigit(next) || (next === '.' && isDigit(text[i + 2] ?? ''))))) {
        let end = i + 1, dots = c === '.' ? 1 : 0;
        while (end < text.length && (isDigit(text[end]) || (text[end] === '.' && !dots++))) end++;
        const n = Number(text.slice(i, end));
        if (end - i > 9 || text[end - 1] === '.' || !Number.isFinite(n)) return null;
        let stop = end;
        while (stop < text.length && isLetter(text[stop])) stop++;
        if (text[stop] === '%' && stop === end) stop++;
        out.push({ t: 'num', n, unit: text.slice(end, stop) });
        i = stop;
      } else if (isLetter(c) || (c === '-' && (isLetter(next) || next === '-'))) {
        let end = i + 1;
        while (end < text.length && (isLetter(text[end]) || isDigit(text[end]) || text[end] === '-')) end++;
        const v = text.slice(i, end);
        i = end;
        if (text[i] !== '(') { out.push({ t: 'word', v }); continue; }
        i++;
        const inside = depth < 3 ? read(depth + 1) : null;
        if (!inside || text[i] !== ')') return null;
        i++;
        out.push({ t: 'fn', v, args: split(inside, ',') });
        continue;
      } else return null;
      // Two values need a space or a sign between them.
      if (i < text.length && !' ,/)'.includes(text[i])) return null;
    }
    return depth ? null : out;
  };
  return read(0);
}
function split(list: Token[], at: ',' | '/'): Token[][] {
  const out: Token[][] = [[]];
  for (const token of list) if (token.t === at) out.push([]); else out[out.length - 1].push(token);
  return out;
}

const round = (n: number) => String(Math.round(n * 1000) / 1000);
/** One size: pixels, or letters of the page (rem), up to the same size; a 0 needs no unit. `%` only where it is given limits, and never `em`: those add up in things inside each other. */
const size = (min: number, max: number, more: { '%'?: [number, number] } = {}): Reader => (list) => {
  const [v] = list;
  if (list.length !== 1 || v.t !== 'num') return null;
  if (v.unit === '') return v.n === 0 && min <= 0 && max >= 0 ? '0' : null;
  const limits = v.unit === 'px' ? [min, max] : v.unit === 'rem' ? [min / 16, max / 16] : v.unit === '%' ? more['%'] : undefined;
  return limits && v.n >= limits[0] && v.n <= limits[1] ? round(v.n) + v.unit : null;
};
const plain = (min: number, max: number): Reader => ([v, ...rest]) => (!rest.length && v?.t === 'num' && !v.unit && v.n >= min && v.n <= max ? round(v.n) : null);
const word = (...words: string[]): Reader => ([v, ...rest]) => (!rest.length && v?.t === 'word' && words.includes(v.v) ? v.v : null);
const oneOf = (...readers: Reader[]): Reader => (list) => { for (const read of readers) { const out = read(list); if (out !== null) return out; } return null; };
/** The same, never more than a part of the width: what is large on a computer gets smaller on a phone. */
const upTo = (part: number, read: Reader): Reader => (list) => { const value = read(list); return value && value !== '0' ? `min(${value},${part}cqw)` : value; };
/** One to four values: the sides. `across` reads those at the left and right. */
const sides = (read: Reader, across = read): Reader => (list) => {
  // One value that is read in two ways is written as two.
  const given = list.length === 1 && across !== read ? [list[0], list[0]] : list, parts = given.map((token, i) => (i % 2 ? across : read)([token]));
  return parts.length > 0 && parts.length <= 4 && !parts.includes(null) ? parts.join(' ') : null;
};
/** Up to `max` values with commas between them. */
const several = (read: Reader, max: number): Reader => (list) => {
  const parts = split(list, ',').map(read);
  return parts.length <= max && !parts.includes(null) ? parts.join(',') : null;
};
/** Single values in any order, each at most once; at least one, and the first of `readers` when it is `must`. */
const anyOrder = (readers: Reader[], must = false): Reader => (list) => {
  const found: (string | null)[] = readers.map(() => null);
  for (const token of list) {
    const at = readers.findIndex((read, i) => found[i] === null && read([token]) !== null);
    if (at < 0) return null;
    found[at] = readers[at]([token]);
  }
  return list.length && !(must && found[0] === null) ? found.filter((part) => part !== null).join(' ') : null;
};
/** The shop's own values, by their names. */
const own = (...names: string[]): Reader => ([v, ...rest]) => {
  if (rest.length || v?.t !== 'fn' || v.v !== 'var' || v.args.length !== 1 || v.args[0].length !== 1) return null;
  const [name] = v.args[0];
  return name.t === 'word' && names.includes(name.v) ? `var(${name.v})` : null;
};

const COLOR_WORDS: ReadonlyMap<string, string> = new Map([
  ['black', '#000000'], ['white', '#ffffff'], ['gray', '#808080'], ['grey', '#808080'], ['silver', '#c0c0c0'], ['red', '#ff0000'], ['maroon', '#800000'], ['orange', '#ffa500'], ['gold', '#ffd700'], ['yellow', '#ffff00'],
  ['olive', '#808000'], ['lime', '#00ff00'], ['green', '#008000'], ['teal', '#008080'], ['aqua', '#00ffff'], ['cyan', '#00ffff'], ['blue', '#0000ff'], ['navy', '#000080'], ['purple', '#800080'], ['indigo', '#4b0082'],
  ['violet', '#ee82ee'], ['magenta', '#ff00ff'], ['fuchsia', '#ff00ff'], ['pink', '#ffc0cb'], ['brown', '#a52a2a'], ['tan', '#d2b48c'], ['beige', '#f5f5dc'], ['ivory', '#fffff0'], ['coral', '#ff7f50'], ['salmon', '#fa8072'],
  ['tomato', '#ff6347'], ['crimson', '#dc143c'], ['khaki', '#f0e68c'], ['lavender', '#e6e6fa'], ['turquoise', '#40e0d0'], ['chocolate', '#d2691e'], ['currentcolor', ''],
]);
const OWN_COLORS = ['--shop-primary', '--shop-on-primary', '--shop-accent', '--shop-on-accent', '--shop-bg', '--shop-surface', '--shop-text'];
/** A color as it is drawn, and how solid it is. */
function colorOf(list: Token[]): { css: string; solid: number } | null {
  const [v] = list;
  if (list.length !== 1) return null;
  if (v.t === 'word') return v.v === 'transparent' ? { css: 'transparent', solid: 0 } : COLOR_WORDS.has(v.v) ? { css: v.v, solid: 1 } : null;
  if (v.t === 'hex') {
    const digits = v.v.slice(1), clear = digits.length === 4 ? digits[3] + digits[3] : digits.length === 8 ? digits.slice(6) : 'ff';
    return { css: v.v, solid: parseInt(clear, 16) / 255 };
  }
  if (v.t !== 'fn') return null;
  if (v.v === 'var') { const css = own(...OWN_COLORS)(list); return css ? { css, solid: 1 } : null; }
  const hsl = v.v === 'hsl' || v.v === 'hsla';
  if (!hsl && v.v !== 'rgb' && v.v !== 'rgba') return null;
  // "1, 2, 3, 0.5" or "1 2 3 / 50%".
  let parts: Token[];
  if (v.args.length === 1) {
    const [channels, clear, ...more] = split(v.args[0], '/');
    if (more.length || channels.length !== 3 || (clear && clear.length !== 1)) return null;
    parts = [...channels, ...(clear ?? [])];
  } else {
    if (v.args.length > 4 || v.args.length < 3 || v.args.some((arg) => arg.length !== 1)) return null;
    parts = v.args.map((arg) => arg[0]);
  }
  const numbers = parts.map((part, i) => {
    if (part.t !== 'num' || part.n < 0) return null;
    if (i === 3) return part.unit === '%' && part.n <= 100 ? part.n / 100 : part.unit === '' && part.n <= 1 ? part.n : null;
    if (hsl) return i === 0 ? (['', 'deg'].includes(part.unit) && part.n <= 360 ? round(part.n) : null) : part.unit === '%' && part.n <= 100 ? `${round(part.n)}%` : null;
    return part.unit === '' && part.n <= 255 ? round(part.n) : null;
  });
  if (numbers.includes(null)) return null;
  const solid = parts.length === 4 ? numbers[3] as number : 1;
  return { css: `${hsl ? 'hsl' : 'rgb'}(${numbers.slice(0, 3).join(' ')}${solid < 1 ? ` / ${round(solid)}` : ''})`, solid };
}
/** The shop's own colors now, by their names. */
export type OwnColors = Readonly<Record<string, string>>;
/** A color that was read, as #rrggbb or #rrggbbaa; null when it is not one color. */
function hexOf(value: string, shop: OwnColors): string | null {
  if (value.startsWith('var(')) return shop[value.slice(4, -1)] ?? null;
  if (value === 'transparent') return '#00000000';
  const word = COLOR_WORDS.get(value);
  if (word !== undefined) return word || null;
  if (value.startsWith('#')) return value.length > 5 ? value : `#${[...value.slice(1)].map((c) => c + c).join('')}`;
  const [, kind, list] = /^(rgb|hsl)\(([^)]*)\)$/.exec(value) ?? [];
  if (!list) return null;
  const [a, b, c, clear = 1] = list.split(/[ /%]+/).filter(Boolean).map(Number), light = c / 100, wide = (b / 100) * Math.min(light, 1 - light);
  const part = (n: number) => { const k = (n + a / 30) % 12; return (light - wide * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255; };
  return `#${[...(kind === 'hsl' ? [part(0), part(8), part(4)] : [a, b, c]), ...(clear < 1 ? [clear * 255] : [])].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
}
const color: Reader = (list) => colorOf(list)?.css ?? null;
/** One that is known: not that of the words around it. */
const fill: Reader = (list) => { const found = color(list); return found === 'currentcolor' ? null : found; };
/** Letters have to be there to be read. */
const ink: Reader = (list) => (colorOf(list)?.solid === 1 ? fill(list) : null);

/** A blend of two to six colors: along a line, or from the middle. */
const blend: Reader = ([v, ...rest]) => {
  if (rest.length || v?.t !== 'fn' || (v.v !== 'linear-gradient' && v.v !== 'radial-gradient')) return null;
  const line = v.v === 'linear-gradient', [first, ...others] = v.args;
  let way: string | null = null;
  const words = first.map((token) => (token.t === 'word' ? token.v : ''));
  if (line && first.length === 1 && first[0].t === 'num' && first[0].unit === 'deg' && Math.abs(first[0].n) <= 360) way = `${round(first[0].n)}deg`;
  else if (line && words[0] === 'to' && ((words.length === 2 && ['top', 'bottom', 'left', 'right'].includes(words[1])) || (words.length === 3 && ['top', 'bottom'].includes(words[1]) && ['left', 'right'].includes(words[2])))) way = words.join(' ');
  else if (!line && words.length === 1 && ['circle', 'ellipse'].includes(words[0])) [way] = words;
  const stops = (way === null ? v.args : others).map((stop) => {
    const shade = fill(stop.slice(0, 1)), at = stop.length === 2 ? size(0, 0, { '%': [0, 100] })(stop.slice(1)) : '';
    return shade === null || at === null || !stop.length || stop.length > 2 ? null : shade + (at && ` ${at}`);
  });
  return stops.length >= 2 && stops.length <= 6 && !stops.includes(null) ? `${v.v}(${[...(way === null ? [] : [way]), ...stops].join(',')})` : null;
};

/** Two to four sizes, a color and `inset`, in any place; `far` is how far it may lie from its thing, `soft` how soft it may be. */
const shadow = (far: number, soft: number, spread: number | null): Reader => (list) => {
  const sizes: Token[] = [], shades: string[] = [];
  let inside = 0;
  for (const token of list) {
    if (token.t === 'num') sizes.push(token);
    else if (spread !== null && token.t === 'word' && token.v === 'inset') inside++;
    else { const shade = color([token]); if (shade === null) return null; shades.push(shade); }
  }
  if (inside > 1 || shades.length > 1 || sizes.length < 2 || sizes.length > (spread === null ? 3 : 4)) return null;
  const parts = sizes.map((token, i) => (i < 2 ? size(-far, far) : i === 2 ? size(0, soft) : size(-(spread ?? 0), spread ?? 0))([token]));
  return parts.includes(null) ? null : [...(inside ? ['inset'] : []), ...parts, ...shades].join(' ');
};

const move = size(-10, 10), grow = plain(0.9, 1.1);
const turn: Reader = ([v, ...rest]) => (!rest.length && v?.t === 'num' && ((v.unit === 'deg' && Math.abs(v.n) <= 5) || v.n === 0) ? `${round(v.n)}deg` : null);
const MOVES: ReadonlyMap<string, [read: Reader, most: number]> = new Map<string, [Reader, number]>([
  ['translate', [move, 2]], ['translatex', [move, 1]], ['translatey', [move, 1]], ['scale', [grow, 2]], ['scalex', [grow, 1]], ['scaley', [grow, 1]], ['rotate', [turn, 1]],
]);
const transform: Reader = (list) => {
  const kinds = new Set<string>();
  const parts = list.map((token) => {
    const [read, most] = (token.t === 'fn' && MOVES.get(token.v)) || [];
    if (token.t !== 'fn' || !read || token.args.length > most!) return null;
    // Each kind once, so they do not add up past the limits.
    const kind = token.v.replace(/[xy]$/, '');
    if (kinds.has(kind)) return null;
    kinds.add(kind);
    const args = token.args.map(read);
    return args.includes(null) ? null : `${token.v}(${args.join(',')})`;
  });
  return parts.length && !parts.includes(null) ? parts.join(' ') : null;
};

/** What can change slowly. */
const MOVING = ['all', 'color', 'background-color', 'border-color', 'border-radius', 'box-shadow', 'text-shadow', 'opacity', 'transform', 'letter-spacing'];
const seconds = (max: number): Reader => ([v, ...rest]) => {
  if (rest.length || v?.t !== 'num' || (v.unit !== 's' && v.unit !== 'ms')) return null;
  const time = v.unit === 's' ? v.n : v.n / 1000;
  return time >= 0 && time <= max ? `${round(time)}s` : null;
};
// The first time is how long, the second how long it waits.
const change: Reader = (list) => anyOrder([seconds(2), seconds(1), word(...MOVING), word('ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear')], true)(list);

const none = word('none');
const LINE = word('solid', 'dashed', 'dotted', 'double', 'none');
const thick = size(0, 20), room = size(0, 200), little = size(0, 40);
const border = anyOrder([LINE, thick, color]);
const DECORATION = word('none', 'underline', 'overline'), WAVE = word('solid', 'dashed', 'dotted', 'double', 'wavy');
type List = [property: string, read: Reader][];
const SIDES = ['top', 'right', 'bottom', 'left'];
const WORDS: List = [
  ['color', ink], ['font-weight', oneOf(word('normal', 'bold'), (list) => { const n = plain(100, 900)(list); return n !== null && Number(n) % 100 === 0 ? n : null; })], ['font-style', word('normal', 'italic')],
];
const CASE: List = [['text-transform', word('none', 'uppercase', 'lowercase', 'capitalize')]];
const PLACED: List = [['text-align', word('left', 'center', 'right', 'justify', 'start', 'end')], ['line-height', oneOf(word('normal'), plain(1, 3))]];
const SPACED: List = [['letter-spacing', oneOf(word('normal'), size(-0.5, 5))], ['word-spacing', oneOf(word('normal'), size(-0.5, 10))]];
const FACE: List = [['font-family', own('--shop-font-heading', '--shop-font-body')]];
/** A color or a blend. All three are drawn as `background`, so a later one takes the place of an earlier one, as a reader would think. */
const BACK: List = [['background', oneOf(fill, blend, none)], ['background-color', fill], ['background-image', blend]];
const EDGE: List = [['border', border], ...SIDES.map((side): List[number] => [`border-${side}`, border]), ['border-width', sides(thick)], ['border-style', sides(LINE)], ['border-color', sides(color)]];
const roomy = (read: Reader, across = read): List => [['padding', sides(read, across)], ...SIDES.map((side, i): List[number] => [`padding-${side}`, i % 2 ? across : read]), ['margin-top', room], ['margin-bottom', room]];
const seen = (least: number): Reader => (list) => plain(least, 1)(list) ?? (list.length === 1 && list[0].t === 'num' && list[0].unit === '%' && list[0].n >= least * 100 && list[0].n <= 100 ? round(list[0].n / 100) : null);
/** For things with nothing of the kind inside them, so these do not add up. */
const alone = (least: number): List => [...EDGE, ...roomy(little),
  ['border-radius', sides(oneOf(size(0, 999, { '%': [0, 50] }), own('--shop-radius', '--shop-button-radius')))], ['box-shadow', oneOf(none, several(shadow(8, 24, 2), 2))],
  ['transform', oneOf(none, transform)], ['opacity', seen(least)], ['transition', oneOf(none, several(change, 6))]];
const HEADING: ReadonlyMap<string, Reader> = new Map<string, Reader>([...WORDS, ...CASE, ...PLACED, ...SPACED, ...FACE, ['text-shadow', oneOf(none, shadow(4, 12, null))],
  ['font-size', (list) => { const value = upTo(12, size(12, 120))(list); return value && `max(12px,${value})`; }]]);
/** What can be changed of each thing, and how far: so little that prices and buttons stay in sight, whatever is written. */
const LISTS: Readonly<Record<CssTarget, ReadonlyMap<string, Reader>>> = {
  section: new Map<string, Reader>([['color', ink], ...CASE, ...PLACED, ...SPACED, ...BACK, ...EDGE, ['border-radius', sides((list) => (list[0].t === 'num' && list[0].unit !== 'rem' ? size(0, 40)(list) : null))], ...roomy(room, upTo(6, size(0, 80)))]),
  heading: HEADING, h1: HEADING, h2: HEADING, h3: HEADING,
  text: new Map<string, Reader>([...WORDS, ...CASE, ...PLACED, ['font-size', size(12, 40)]]),
  link: new Map<string, Reader>([...WORDS, ['background-color', ink], ['text-decoration', anyOrder([DECORATION, WAVE, size(0, 3), color], true)], ['text-underline-offset', size(0, 10)]]),
  button: new Map<string, Reader>([...WORDS, ...CASE, ...SPACED, ...FACE, ...BACK, ['font-size', size(12, 40)], ...alone(0.6)]),
  picture: new Map<string, Reader>(alone(0.3)),
};
const HOVERED: ReadonlySet<CssTarget> = new Set(['button', 'link', 'picture']);
/** What reaches out of its thing. Sections are cut off at their edges (shop-sections.tsx), except one whose search suggestions open over what comes after it: there these are left out. */
const reaches = ([name, value]: [string, string]): boolean => value !== 'none' && (name === 'transform' || name === 'text-shadow' || (name === 'box-shadow' && value.split(',').some((part) => !part.startsWith('inset'))));
/** Every name that works, with what can be changed of it. */
export const OWN_CSS_LISTS: ReadonlyMap<string, readonly string[]> = new Map([...NAMES].map(([name, of]) => [name, [...LISTS[of].keys()]]));
const KNOWN = new Set([...OWN_CSS_LISTS.values()].flat());

// ---------------------------------------------------------------------------------------------------------------- The text

/** Outside comments only these are read: all of them ASCII, so no letter can look like another. */
const SIGNS = new Set('\n abcdefghijklmnopqrstuvwxyz0123456789#.,:;(){}%@+/-');
/** The text as it is kept: one kind of line break, no tabs, nothing around it. */
export const tidyCss = (text: string): string => text.replace(/\r\n?|\f/g, '\n').replace(/\t/g, '  ').trim();

export function parseOwnCss(typed: string): { rules: CssRule[]; problems: CssProblem[] } {
  const problems: CssProblem[] = [], rules: CssRule[] = [];
  const refuse = (line: number, code: CssProblemCode, word = '', of?: string) => { problems.push({ line, code, word: word.replace(/\s+/g, ' ').trim().slice(0, 40), ...(of && { of }) }); };
  const all = { rules: [], problems };
  // Anything wrong with the signs themselves, and nothing of the text is used.
  if (typed.length > OWN_CSS_MAX * 4) { refuse(1, 'long'); return all; }
  const kept = tidyCss(typed);
  if (kept.length > OWN_CSS_MAX) { refuse(1, 'long'); return all; }
  // What a database refuses, and what turns the order of the signs around; not in a comment either.
  const hidden = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]|\p{Surrogate}/u.exec(kept);
  if (hidden) { refuse(kept.slice(0, hidden.index).split('\n').length, 'sign', `U+${hidden[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`); return all; }
  let text = '', line = 1;
  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    // Never, not even in a comment.
    if (c === '\\' || c === '<') { refuse(line, 'sign', c); return all; }
    if (c === '/' && kept[i + 1] === '*') {
      const end = kept.indexOf('*/', i + 2);
      if (end < 0) { refuse(line, 'open', '/*'); return all; }
      const note = kept.slice(i, end);
      if (note.includes('\\') || note.includes('<')) { refuse(line, 'sign', note.includes('<') ? '<' : '\\'); return all; }
      // A space in its place, so the two sides of a comment never become one word.
      const breaks = note.split('\n').length - 1;
      text += ' ' + '\n'.repeat(breaks);
      line += breaks;
      i = end + 1;
      continue;
    }
    const small = c >= 'A' && c <= 'Z' ? c.toLowerCase() : c;
    if (!SIGNS.has(small)) { refuse(line, 'sign', String.fromCodePoint(kept.codePointAt(i)!)); return all; }
    if (c === '\n') line++;
    text += small;
  }

  // Line numbers of places in `text`, which are only ever asked for going forward.
  let seen = 0, at = 1;
  const lineOf = (place: number) => { for (; seen < place; seen++) if (text[seen] === '\n') at++; return at; };
  const first = (from: number, to: number) => { while (from < to && (text[from] === ' ' || text[from] === '\n')) from++; return from; };
  const flat = (from: number, to: number) => text.slice(from, to).replace(/[\n ]+/g, ' ').trim();
  /** The place after the block that opens at `open`; -1 when it never closes. */
  const closing = (open: number) => { let depth = 0; for (let i = open; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) return i; } return -1; };

  /** What a block changes of each of its names: a line that is not for one of them counts for none. */
  const body = (from: number, to: number, of: readonly CssTarget[]): CssRule['set'][] => {
    const sets: CssRule['set'][] = of.map(() => []);
    for (let start = from; start < to;) {
      let end = text.indexOf(';', start);
      if (end < 0 || end > to) end = to;
      const begin = first(start, end);
      if (begin < end) {
        const where = lineOf(begin), colon = text.indexOf(':', begin), name = flat(begin, colon < 0 || colon > end ? end : colon);
        if (colon < 0 || colon > end || !name) refuse(where, 'form', flat(begin, end));
        else if (!KNOWN.has(name)) refuse(where, 'property', name);
        else {
          const written = flat(colon + 1, end), parts = tokens(written), not = of.find((one) => !LISTS[one].has(name));
          const values = parts?.length && !not ? of.map((one) => LISTS[one].get(name)!(parts)) : [null];
          if (not) refuse(where, 'target', name, not);
          else if (values.includes(null)) refuse(where, 'value', written, name);
          else {
            const drawn = name.startsWith('background') ? 'background' : name;
            sets.forEach((set, i) => {
              const before = drawn === 'background' ? set.findIndex(([one]) => one === drawn) : -1;
              if (before >= 0) set.splice(before, 1);
              set.push([drawn, values[i]!]);
            });
          }
        }
      }
      start = end + 1;
    }
    return sets;
  };
  const block = (from: number, to: number, width?: 'phone' | 'wide') => {
    for (let start = first(from, to); start < to; start = first(start, to)) {
      const where = lineOf(start), open = text.indexOf('{', start), stop = text.indexOf(';', start);
      if (text[start] === '}') { refuse(where, 'form', '}'); start++; continue; }
      if (text[start] === ';' || open < 0 || open >= to || (stop >= 0 && stop < open)) {
        // "@import x;" and other things without a block.
        const end = stop < 0 || stop >= to ? to : stop;
        refuse(where, text[start] === '@' ? 'at' : 'form', flat(start, end) || ';');
        start = end + 1;
        continue;
      }
      const head = flat(start, open), end = closing(open);
      if (end < 0) { refuse(where, 'open', head); return; }
      if (text[start] === '@') {
        const wanted = width ? undefined : WIDTHS.get(head.replace(/ /g, ''));
        // "@media(" and "@ media" are written alike by nobody who means a width.
        if (wanted && head.startsWith('@media')) block(open + 1, end, wanted); else refuse(where, 'at', head);
      } else {
        const selectors = head.split(',').map((part) => {
          const [name, ...state] = part.trim().split(':'), of = NAMES.get(name);
          return of && (!state.length || (state.length === 1 && state[0] === 'hover')) ? { of, hover: state.length > 0 } : null;
        });
        const inner = text.indexOf('{', open + 1), still = selectors.find((one) => one?.hover && !HOVERED.has(one.of));
        if (selectors.includes(null)) refuse(where, 'selector', head);
        else if (still) refuse(where, 'target', ':hover', still.of);
        else if (inner >= 0 && inner < end) refuse(lineOf(inner), 'form', '{');
        else {
          const sets = body(open + 1, end, selectors.map((one) => one!.of));
          selectors.forEach((one, i) => { if (sets[i].length) rules.push({ ...(width && { at: width }), ...one!, set: sets[i] }); });
        }
      }
      start = end + 1;
    }
  };
  block(0, text.length);
  return { rules, problems };
}

// ---------------------------------------------------------------------------------------------------------------- Drawing

/** The class a section gets for its own CSS: other words, another class, so an older drawing of the same section beside it keeps its own. */
export function ownCssClass(id: string, css: string): string {
  let hash = 5381;
  for (let i = 0; i < css.length; i++) hash = (Math.imul(hash, 33) ^ css.charCodeAt(i)) >>> 0;
  return `own-${id.replace(/[^a-z0-9]/g, '')}-${hash.toString(36)}`;
}

export interface OwnCssLook {
  /** Nothing cuts the section off. */
  open?: boolean;
  /** The shop's colors in the section, which its names stand for: those from before the CSS, so a color never turns on itself. */
  colors?: OwnColors;
  /** Its background is from the CSS: the shop's colors in it were chosen again for it (design.ts), or there are none that can be read on all of it, and prices and cards lie on the shop's own color. */
  on?: 'fitted' | 'mixed' | null;
}
/** The rules of a section as they are drawn, each under the section's own class; '' when there are none. */
export function drawOwnCss(id: string, css: string, { open = false, colors = {}, on }: OwnCssLook = {}): string {
  const scope = `.${ownCssClass(id, css)}`.repeat(2);
  const rules = parseOwnCss(css).rules.flatMap(({ at, of, hover, set: all }) => {
    const set = open ? all.filter((one) => !reaches(one)) : all;
    if (!set.length) return [];
    const rule = `${scope}${TARGETS[of]}${hover ? ':hover' : ''}{${set.map(([name, value]) => `${name}:${value.replace(/var\((--shop-[a-z-]+)\)/g, (word, key: string) => colors[key] ?? word)}`).join(';')}}`;
    return at ? `${CONTAINER[at]}{${rule}}` : rule;
  });
  if (!rules.length) return '';
  return [
    ...(on === 'fitted' ? [`${scope}{color:var(--shop-text)}`] : []),
    // Nothing that words take from the section reaches these.
    `${scope} ${KEPT}{color:var(--shop-text);letter-spacing:var(--shop-body-spacing,normal);word-spacing:normal;text-shadow:none;text-transform:none;line-height:var(--shop-body-leading,1.5)}`,
    ...(on === 'mixed' ? [`${scope} :is([data-product-card],[data-shop-line]){background:var(--shop-surface)}`] : []),
    ...rules,
  ].join('\n');
}

/** `backs`: every color of its background; see-through ones as they are. */
export interface OwnCssPaint { color?: string; backs?: string[] }
/** The colors each name gets, on phones or on wide screens: for the colors of what lies on them, and for the check before publishing. */
export function ownCssColors(css: string, colors: OwnColors, width: 'phone' | 'wide'): Partial<Record<CssTarget | `${CssTarget}:hover`, OwnCssPaint>> {
  const out: ReturnType<typeof ownCssColors> = {};
  for (const { at, of, hover, set } of parseOwnCss(css).rules) {
    if (at && at !== width) continue;
    for (const target of of === 'heading' ? ['h1', 'h2', 'h3'] as const : [of]) for (const [name, value] of set) {
      const paint = name === 'color' || name === 'background' ? out[hover ? `${target}:hover` as const : target] ??= {} : {};
      if (name === 'color') paint.color = hexOf(value, colors) ?? undefined;
      // The parts of a blend that are no color are its way and its places.
      else if (name === 'background') paint.backs = value === 'none' ? ['#00000000'] : (value.includes('gradient(') ? value.slice(value.indexOf('(') + 1, -1).split(',').map((stop) => stop.replace(/ [\d.]+%?$/, '')) : [value]).flatMap((one) => hexOf(one, colors) ?? []);
    }
  }
  return out;
}

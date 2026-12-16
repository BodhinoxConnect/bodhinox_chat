/**
 * The owner's own CSS for one section, for people who know CSS. One small strict parser reads it on saving, where anything it does not know is
 * refused with its line, and again on drawing, where that is left out. What is drawn is put together from the parts that were read (numbers,
 * listed words, listed functions), never from the typed text, and only ever for things inside the section.
 * No imports, so it can be run by itself.
 */

/** The longest text that is kept. */
export const OWN_CSS_MAX = 2000;

export type CssTarget = 'section' | 'heading' | 'h1' | 'h2' | 'h3' | 'text' | 'button' | 'picture' | 'link';
export interface CssRule { /** Only on phones, or only on wide screens: the width of the shop's own frame. */ at?: 'phone' | 'wide'; selectors: { of: CssTarget; hover: boolean }[]; set: [property: string, value: string][] }
/** Why a line is refused: `long` the whole text, `sign` a character, `open` a comment or bracket that is not closed, `form` something that is not `name: value;`. */
export type CssProblemCode = 'long' | 'sign' | 'open' | 'form' | 'at' | 'selector' | 'property' | 'value';
export interface CssProblem { line: number; code: CssProblemCode; word: string; /** For `value`: the property. */ of?: string }

// ---------------------------------------------------------------------------------------------------------------- Selectors

/** What can be named, and the things of the shop each stands for. Written unquoted: nothing in what is drawn needs a quote, `<`, `>` or `&`. */
const TARGETS: Record<CssTarget, string> = {
  section: '', heading: ' :is(h1,h2,h3)', h1: ' h1', h2: ' h2', h3: ' h3', text: ' :is(p,li)', picture: ' img',
  // A label has the form of a button, and a link that is drawn as a button is one.
  button: ' [class*=shop-button-radius][class*=font-semibold]:not([class*=inline-block])', link: ' a:not([class*=shop-button-radius])',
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
/** One size: pixels, or letters of the page (rem), up to the same size; a 0 needs no unit. `em` and `%` only where they are given limits. */
const size = (min: number, max: number, more: { em?: [number, number]; '%'?: [number, number] } = {}): Reader => (list) => {
  const [v] = list;
  if (list.length !== 1 || v.t !== 'num') return null;
  if (v.unit === '') return v.n === 0 && min <= 0 && max >= 0 ? '0' : null;
  const limits = v.unit === 'px' ? [min, max] : v.unit === 'rem' ? [min / 16, max / 16] : v.unit === 'em' ? more.em : v.unit === '%' ? more['%'] : undefined;
  return limits && v.n >= limits[0] && v.n <= limits[1] ? round(v.n) + v.unit : null;
};
const plain = (min: number, max: number): Reader => ([v, ...rest]) => (!rest.length && v?.t === 'num' && !v.unit && v.n >= min && v.n <= max ? round(v.n) : null);
const word = (...words: string[]): Reader => ([v, ...rest]) => (!rest.length && v?.t === 'word' && words.includes(v.v) ? v.v : null);
const oneOf = (...readers: Reader[]): Reader => (list) => { for (const read of readers) { const out = read(list); if (out !== null) return out; } return null; };
/** One to four values: the sides. */
const sides = (read: Reader): Reader => (list) => {
  const parts = list.map((token) => read([token]));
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

const COLOR_WORDS = new Set(['black', 'white', 'gray', 'grey', 'silver', 'red', 'maroon', 'orange', 'gold', 'yellow', 'olive', 'lime', 'green', 'teal', 'aqua', 'cyan', 'blue', 'navy', 'purple', 'indigo', 'violet', 'magenta', 'fuchsia', 'pink',
  'brown', 'tan', 'beige', 'ivory', 'coral', 'salmon', 'tomato', 'crimson', 'khaki', 'lavender', 'turquoise', 'chocolate', 'currentcolor']);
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
const color: Reader = (list) => colorOf(list)?.css ?? null;
/** Letters have to be there to be read. */
const ink: Reader = (list) => { const found = colorOf(list); return found && found.solid >= 0.3 ? found.css : null; };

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
    const shade = color(stop.slice(0, 1)), at = stop.length === 2 ? size(0, 0, { '%': [0, 100] })(stop.slice(1)) : '';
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

const move = size(-60, 60, { em: [-3, 3] }), grow = plain(0.8, 1.2);
const turn: Reader = ([v, ...rest]) => (!rest.length && v?.t === 'num' && ((v.unit === 'deg' && Math.abs(v.n) <= 15) || v.n === 0) ? `${round(v.n)}deg` : null);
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
const thick = size(0, 20), room = size(0, 200), corner = oneOf(size(0, 999, { '%': [0, 50] }), own('--shop-radius', '--shop-button-radius'));
const border = anyOrder([LINE, thick, color]);
const DECORATION = word('none', 'underline', 'overline', 'line-through'), WAVE = word('solid', 'dashed', 'dotted', 'double', 'wavy');
const SIDES = ['top', 'right', 'bottom', 'left'];

const PROPERTIES: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ['color', ink], ['background', oneOf(color, blend, none)], ['background-color', color], ['background-image', oneOf(blend, none)],
  ['border', border], ...SIDES.map((side): [string, Reader] => [`border-${side}`, border]), ['border-width', sides(thick)], ['border-style', sides(LINE)], ['border-color', sides(color)],
  ['border-radius', sides(corner)], ['box-shadow', oneOf(none, several(shadow(60, 100, 40), 4))], ['text-shadow', oneOf(none, several(shadow(20, 40, null), 3))],
  ['padding', sides(room)], ...SIDES.map((side): [string, Reader] => [`padding-${side}`, room]), ['margin-top', room], ['margin-bottom', room],
  ['font-size', size(10, 120, { em: [0.6, 4], '%': [60, 400] })], ['font-weight', oneOf(word('normal', 'bold'), (list) => { const n = plain(100, 900)(list); return n !== null && Number(n) % 100 === 0 ? n : null; })],
  ['font-style', word('normal', 'italic')], ['font-family', own('--shop-font-heading', '--shop-font-body')], ['line-height', oneOf(word('normal'), plain(0.8, 3), size(10, 200, { em: [0.8, 3], '%': [80, 300] }))],
  ['letter-spacing', oneOf(word('normal'), size(-3, 20, { em: [-0.1, 1] }))], ['word-spacing', oneOf(word('normal'), size(-3, 40, { em: [-0.1, 2] }))],
  ['text-align', word('left', 'center', 'right', 'justify', 'start', 'end')], ['text-transform', word('none', 'uppercase', 'lowercase', 'capitalize')],
  ['text-decoration', anyOrder([DECORATION, WAVE, size(0, 10), color], true)], ['text-underline-offset', size(0, 20, { em: [0, 1] })],
  ['transform', oneOf(none, transform)], ['opacity', (list) => plain(0.3, 1)(list) ?? (list[0]?.t === 'num' && list[0].unit === '%' && list.length === 1 && list[0].n >= 30 && list[0].n <= 100 ? round(list[0].n / 100) : null)],
  ['transition', oneOf(none, several(change, 6))],
]);
export const OWN_CSS_PROPERTIES: readonly string[] = [...PROPERTIES.keys()];
export const OWN_CSS_TARGETS: readonly string[] = [...NAMES.keys()];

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

  const body = (from: number, to: number): CssRule['set'] => {
    const set: CssRule['set'] = [];
    for (let start = from; start < to;) {
      let end = text.indexOf(';', start);
      if (end < 0 || end > to) end = to;
      const begin = first(start, end);
      if (begin < end) {
        const where = lineOf(begin), colon = text.indexOf(':', begin), name = flat(begin, colon < 0 || colon > end ? end : colon);
        if (colon < 0 || colon > end || !name) refuse(where, 'form', flat(begin, end));
        else {
          const read = PROPERTIES.get(name), written = flat(colon + 1, end);
          if (!read) refuse(where, 'property', name);
          else {
            const parts = tokens(written), value = parts && parts.length ? read(parts) : null;
            if (value === null) refuse(where, 'value', written, name); else set.push([name, value]);
          }
        }
      }
      start = end + 1;
    }
    return set;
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
        const inner = text.indexOf('{', open + 1);
        if (selectors.includes(null)) refuse(where, 'selector', head);
        else if (inner >= 0 && inner < end) refuse(lineOf(inner), 'form', '{');
        else {
          const set = body(open + 1, end);
          if (set.length) rules.push({ ...(width && { at: width }), selectors: selectors as CssRule['selectors'], set });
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

/** The rules of a section as they are drawn, each under the section's own class; '' when there are none. */
export function drawOwnCss(id: string, css: string): string {
  const scope = `.${ownCssClass(id, css)}`;
  return parseOwnCss(css).rules.map(({ at, selectors, set }) => {
    const rule = `${selectors.map(({ of, hover }) => scope + scope + TARGETS[of] + (hover ? ':hover' : '')).join(',')}{${set.map(([name, value]) => `${name}:${value}`).join(';')}}`;
    return at ? `${CONTAINER[at]}{${rule}}` : rule;
  }).join('\n');
}

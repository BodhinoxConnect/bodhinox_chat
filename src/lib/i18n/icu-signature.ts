import { createTranslator } from 'next-intl';

// ---------------------------------------------------------------------------
// Placeholder signature
//
// A translation that keeps every key but renames `{count}` to `{contagem}`,
// drops a `<strong>` tag, or loses the `other` plural branch passes the key
// parity check and still breaks at runtime (MISSING_VALUE / INVALID_MESSAGE,
// which next-intl reports to onError and then renders the keypath). The
// signature below is what must be identical between en and a translation:
//
//   args  — every ICU argument name the call site must supply (`count`,
//           `date`, …). Only the name: plural/select categories are
//           language-specific (ko has no plural and renders `{count}` alone,
//           a Slavic locale would add `few`/`many`), and a number/date style
//           is a presentation choice — neither changes the values contract.
//   tags  — every rich-text tag name, e.g. `strong`, `link`
//
// It is a deliberately small ICU MessageFormat tokenizer rather than a
// dependency: @formatjs/icu-messageformat-parser is only a transitive
// dependency of next-intl and is not declared in package.json. Its
// agreement with next-intl's own parser is asserted in
// src/i18n/messages.test.ts, so drift between the two would fail loudly
// instead of silently accepting.
// ---------------------------------------------------------------------------

export type Signature = { args: string[]; tags: string[] };
/** Option names (`one`, `other`, `=0`, ...) of every plural, selectordinal and select, by `<argument> <type>`. */
export type Branches = Record<string, string[]>;

class IcuParseError extends Error {}

/** One pass over a message: its signature, its branches, and the words a reader sees (every branch, no arguments or tags). */
function parseIcu(message: string): Signature & { branches: Branches; text: string } {
  const branches: Record<string, Set<string>> = {};
  let text = '';
  const args = new Set<string>();
  const tags = new Set<string>();
  let i = 0;
  const len = message.length;

  const fail = (why: string): never => {
    throw new IcuParseError(`${why} at offset ${i} in ${JSON.stringify(message)}`);
  };
  const peek = () => message[i];
  const skipWs = () => {
    while (i < len && /\s/.test(message[i])) i++;
  };
  const readIdent = () => {
    const m = /^[A-Za-z0-9_]+/.exec(message.slice(i));
    if (!m) return '';
    i += m[0].length;
    return m[0];
  };

  // Parses literal text and nested elements until an unmatched `}` (left
  // unconsumed) or end of input. `inPlural` makes `#` quotable, as in ICU.
  const parseMessage = (depth: number, inPlural: boolean) => {
    while (i < len) {
      const ch = peek();
      if (ch === "'") {
        const next = message[i + 1];
        if (next === "'") {
          text += "'";
          i += 2;
          continue;
        }
        // An apostrophe only starts a quoted literal when it precedes a
        // syntax character; otherwise it's just an apostrophe (can't, it's).
        if (next === '{' || next === '}' || next === '<' || next === '>' || (inPlural && next === '#')) {
          i++;
          while (i < len) {
            if (peek() === "'") {
              if (message[i + 1] === "'") {
                text += "'";
                i += 2;
                continue;
              }
              i++;
              break;
            }
            text += message[i++];
          }
          continue;
        }
        text += message[i++];
        continue;
      }
      if (ch === '{') {
        text += ' ';
        i++;
        parseArgument(depth, inPlural);
        continue;
      }
      if (ch === '}') {
        if (depth === 0) fail('unmatched }');
        return;
      }
      if (ch === '<' && /[A-Za-z/]/.test(message[i + 1] ?? '')) {
        parseTag(depth, inPlural);
        continue;
      }
      text += message[i++];
    }
  };

  const parseArgument = (depth: number, inPlural: boolean) => {
    skipWs();
    const name = readIdent();
    if (!name) fail('expected argument name');
    skipWs();
    if (peek() === '}') {
      i++;
      args.add(name);
      return;
    }
    if (peek() !== ',') fail('expected , or } after argument name');
    i++;
    skipWs();
    const type = readIdent();
    if (!type) fail('expected argument type');
    skipWs();
    if (peek() === '}') {
      i++;
      args.add(name);
      return;
    }
    if (peek() !== ',') fail('expected , or } after argument type');
    i++;
    skipWs();

    if (type === 'plural' || type === 'selectordinal' || type === 'select') {
      if (message.startsWith('offset:', i)) {
        i += 'offset:'.length;
        skipWs();
        if (!readIdent()) fail('expected offset value');
        skipWs();
      }
      const options: string[] = [];
      while (i < len && peek() !== '}') {
        const m = /^[^\s{}]+/.exec(message.slice(i));
        if (!m) return fail('expected plural/select option selector');
        i += m[0].length;
        skipWs();
        if (peek() !== '{') fail('expected { after option selector');
        i++;
        text += ' ';
        parseMessage(depth + 1, inPlural || type !== 'select');
        if (peek() !== '}') fail('unterminated option');
        i++;
        skipWs();
        options.push(m[0]);
      }
      if (i >= len) fail('unterminated plural/select');
      i++;
      if (options.length === 0) fail('plural/select without options');
      args.add(name);
      for (const option of options) (branches[`${name} ${type}`] ??= new Set()).add(option);
      return;
    }

    // number/date/time with a style or skeleton: opaque up to the closing brace.
    while (i < len && peek() !== '}') i++;
    if (i >= len) fail('unterminated argument style');
    i++;
    args.add(name);
  };

  const parseTag = (depth: number, inPlural: boolean) => {
    i++; // <
    if (peek() === '/') {
      // Closing tag: the opening tag already recorded the name.
      const end = message.indexOf('>', i);
      if (end === -1) fail('unterminated closing tag');
      i = end + 1;
      return;
    }
    const name = /^[A-Za-z][\w-]*/.exec(message.slice(i));
    if (!name) return fail('expected tag name');
    i += name[0].length;
    if (message.startsWith('/>', i)) {
      i += 2;
      tags.add(name[0]);
      return;
    }
    // next-intl / formatjs tags carry no attributes — `<strong class="x">`
    // is INVALID_TAG there too, and such strings go through t.raw().
    if (peek() !== '>') fail('tag attributes are not ICU');
    i++;
    tags.add(name[0]);
    parseMessage(depth, inPlural);
    // Children stop at an unmatched `}` (our caller's) or end of input;
    // the closing tag itself is consumed by the loop above when reached.
  };

  parseMessage(0, false);
  return {
    args: [...args].sort(), tags: [...tags].sort(), text,
    branches: Object.fromEntries(Object.entries(branches).map(([key, names]) => [key, [...names].sort()] as const).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

export function icuSignature(message: string): Signature {
  const { args, tags } = parseIcu(message);
  return { args, tags };
}

/** The plural, selectordinal and select options of a message next-intl can parse. Throws on any other. */
export function icuBranches(message: string): Branches {
  return parseIcu(message).branches;
}

/** What a reader sees of a message next-intl can parse: every branch, without argument names, tags and quoting. Throws on any other. */
export function icuText(message: string): string {
  return parseIcu(message).text;
}

export function tryIcuSignature(message: string): Signature | null {
  try {
    return icuSignature(message);
  } catch (err) {
    if (err instanceof IcuParseError) return null;
    throw err;
  }
}

/** Signature for strings next-intl cannot parse (WhatsApp `{{1}}`, raw HTML). */
export function rawSignature(message: string): Signature {
  const curly = [...message.matchAll(/\{\{\s*[^{}]*?\s*\}\}/g)].map((m) => m[0].replace(/\s+/g, ''));
  const html = [...message.matchAll(/<([A-Za-z][\w-]*)/g)].map((m) => m[1]);
  return { args: [...new Set(curly)].sort(), tags: [...new Set(html)].sort() };
}

/** Does next-intl's own parser accept this string? Mirrors src/i18n/icu-safety.test.ts. */
export function nextIntlParses(message: string): boolean {
  let code = '';
  const t = createTranslator({
    locale: 'en',
    messages: { probe: message },
    onError: (err) => {
      code = err.code;
    },
  });
  // The values make next-intl's production build (Node, scripts/i18n-fill.ts) parse too: without any it returns the text as it is.
  t('probe' as never, { probe: 1 } as never);
  return code !== 'INVALID_MESSAGE';
}

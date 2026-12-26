/**
 * WhatsApp text formatting as typed parts (A01, 215): *bold*, _italic_, ~strikethrough~, `code` and ```code block```.
 * Never HTML: render the parts as text nodes. Client-safe, pure, and linear in the length of the text.
 *
 * A mark opens when a letter or digit does not come right before it and no space comes right after it; it closes the other
 * way round, on the same line. So snake_case, 2*3*4 and an unclosed mark stay as typed, as do doubled marks (** or ___).
 * Different marks nest; crossed ones do not. Marks inside code, a link or an @mention mean nothing.
 */
export type TextPart =
  | { type: 'text' | 'code' | 'codeblock'; text: string }
  | { type: 'bold' | 'italic' | 'strike'; children: TextPart[] };

const STYLES = { '*': 'bold', _: 'italic', '~': 'strike' } as const;
type Mark = keyof typeof STYLES;
const WORD = /[\p{L}\p{N}\p{M}]/u;
/** A code block | a link or mention | inline code | a mark | a line break. */
const TOKENS = /```(?!`)([\s\S]+?)```|((?:https?:\/\/|www\.)[^\s<>`]+|@[\p{L}\p{N}\p{M}_.]+)|`([^`\n]+)`|([*_~])|\n/giu;
/** Not part of a link when it ends with them: the closing mark of *https://example.com* or the end of a sentence. */
const LINK_END = '*_~.,;:!?)\'"]';

export function parseWhatsAppText(text: string): TextPart[] {
  if (!/[*_~`]/.test(text)) return text ? [{ type: 'text', text }] : [];
  const out: TextPart[] = [];
  let open: { mark: Mark; at: number }[] = [];
  const addText = (list: TextPart[], value: string) => {
    const last = list[list.length - 1];
    if (!value) return;
    // An opener's place in the list must stay its own, so text is only joined when the parts are built (join).
    if (last?.type === 'text' && open.every((o) => o.at < list.length - 1)) last.text += value;
    else list.push({ type: 'text', text: value });
  };
  let done = 0;
  TOKENS.lastIndex = 0;
  for (let match = TOKENS.exec(text); match; match = TOKENS.exec(text)) {
    addText(out, text.slice(done, match.index));
    const [token, block, link, code, mark] = match;
    let end = match.index + token.length;
    if (block !== undefined || code !== undefined) {
      const inner = block ?? code;
      if (block !== undefined) open = [];
      if (inner.trim()) out.push(block !== undefined ? { type: 'codeblock', text: block.replace(/^\r?\n/, '') } : { type: 'code', text: inner });
      else addText(out, token);
    } else if (link) {
      while (end > match.index + 1 && LINK_END.includes(text[end - 1])) end--;
      addText(out, text.slice(match.index, end));
      TOKENS.lastIndex = end;
    } else if (mark) {
      const before = charBefore(text, match.index), after = charAt(text, end);
      const lone = before !== mark && after !== mark;
      const opener = open.findIndex((o) => o.mark === mark);
      if (lone && opener >= 0 && !/^\s?$/.test(before) && !WORD.test(after)) {
        const children = join(out.splice(open[opener].at).slice(1));
        open = open.slice(0, opener);
        out.push({ type: STYLES[mark as Mark], children });
      } else {
        if (lone && opener < 0 && !WORD.test(before) && !/^\s?$/.test(after)) open.push({ mark: mark as Mark, at: out.length });
        // Kept as its own part: it is the literal character until a closing mark removes it.
        out.push({ type: 'text', text: mark });
      }
    } else {
      open = [];
      addText(out, token);
    }
    done = end;
  }
  addText(out, text.slice(done));
  return join(out);
}

const charAt = (text: string, index: number) => (index < text.length ? String.fromCodePoint(text.codePointAt(index)!) : '');
/** The whole character before `index` (some letters take two units). */
function charBefore(text: string, index: number): string {
  if (index <= 0) return '';
  const pair = index > 1 ? text.codePointAt(index - 2)! : 0;
  return pair > 0xffff ? String.fromCodePoint(pair) : text[index - 1];
}

/** Neighbouring text parts as one. */
function join(parts: TextPart[]): TextPart[] {
  const out: TextPart[] = [];
  for (const part of parts) {
    const last = out[out.length - 1];
    if (part.type === 'text' && last?.type === 'text') out[out.length - 1] = { type: 'text', text: last.text + part.text };
    else out.push(part);
  }
  return out;
}

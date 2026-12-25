// v1.2-w4 chat frame: splits message text into plain text and http(s) links. Pure. Only absolute
// http:// and https:// URLs become links (javascript:, data:, mailto: and bare www. stay text);
// trailing punctuation is left out of the link. React renders every segment as text.

export type Segment = { kind: 'text'; value: string } | { kind: 'link'; value: string; href: string };

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?)\]}'"]+$/;

function safeHref(candidate: string): string | null {
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export function linkify(text: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  const push = (value: string) => {
    if (!value) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === 'text') prev.value += value;
    else out.push({ kind: 'text', value });
  };
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    // Only at a word boundary: "xhttp://" is not a link.
    if (start > 0 && /[A-Za-z0-9]/.test(text[start - 1])) continue;
    const raw = match[0];
    const value = raw.replace(TRAILING, '');
    const href = value.length > 'https://'.length - 1 ? safeHref(value) : null;
    if (!href) continue;
    push(text.slice(last, start));
    out.push({ kind: 'link', value, href });
    last = start + value.length;
  }
  push(text.slice(last));
  return out;
}

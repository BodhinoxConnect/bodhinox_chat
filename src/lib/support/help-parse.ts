// Khaga Support help articles: built from the product docs (docs/user-guide.md and the member-facing
// guides) by scripts/build-help-articles.ts into help-articles.json, which the server searches and
// Khaga answers from. Pure, so the build script and the drift test share it.
//
// Each "##" section becomes one article, or, when it has "###" subsections, its introduction and each
// subsection become their own. Markdown is flattened to plain text: links keep their words, tables
// become "a · b · c" lines, emphasis and code marks are dropped.

export interface HelpArticle {
  /** Stable slug: the doc name and the heading, e.g. "user-guide/connect-the-official-whatsapp-cloud-api". */
  id: string;
  title: string;
  /** The doc the article comes from (its "#" title). */
  guide: string;
  body: string;
}

export interface HelpDoc {
  /** File name without .md, e.g. "user-guide". */
  name: string;
  markdown: string;
  /** '##' headings (as written, without the hashes) to leave out, and '#' for the introduction: operator notes, not member help. */
  skip?: readonly string[];
}

export const HELP_BODY_MAX = 3000;

export function slugify(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

/** "9a. Click-to-WhatsApp ads" -> "Click-to-WhatsApp ads". */
const cleanHeading = (heading: string) => flattenInline(heading.replace(/^\d+[a-z]?\.\s+/i, '')).trim();

function flattenInline(text: string): string {
  let out = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1');
  // Again until nothing changes: taking out one tag can join the pieces of another.
  for (let before = ''; before !== out;) {
    before = out;
    out = out.replace(/<[^>]+>/g, '');
  }
  return out;
}

/** Markdown block text to plain text lines. */
export function flattenMarkdown(markdown: string): string {
  const out: string[] = [];
  // The docs wrap their lines; a wrapped line joins the one before it, so a paragraph reads as one.
  let inText = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^\s*\|?\s*:?-{3,}/.test(line) && /^[\s|:-]+$/.test(line)) continue; // table separator
    if (/^\s*\|/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => flattenInline(c).trim()).filter(Boolean);
      if (cells.length) out.push(cells.join(' · '));
      inText = false;
      continue;
    }
    if (/^\s*```/.test(line)) { inText = false; continue; }
    const text = line.replace(/^\s*>\s?/, '');
    if (inText && text.trim() && !/^\s*(?:[-*+]|\d+[.)])\s/.test(text)) out[out.length - 1] += ` ${text.trim()}`;
    else out.push(text);
    inText = !!text.trim();
  }
  return out.map(flattenInline).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const clip = (text: string) => (text.length > HELP_BODY_MAX ? `${text.slice(0, HELP_BODY_MAX - 1).trimEnd()}…` : text);

/** The articles of one doc, in document order. */
export function parseHelpDoc(doc: HelpDoc): HelpArticle[] {
  const lines = doc.markdown.split(/\r?\n/);
  const guide = cleanHeading((lines.find((l) => /^#\s/.test(l)) ?? `# ${doc.name}`).replace(/^#\s+/, ''));
  const skip = new Set((doc.skip ?? []).map((s) => s.trim()));
  const articles: HelpArticle[] = [];
  // Text before the first '##' is the guide's own introduction (skip '#' leaves it out).
  let section: { heading: string; title: string; skip: boolean } | null = { heading: '#', title: guide, skip: skip.has('#') };
  let current: { title: string; lines: string[] } | null = { title: guide, lines: [] };
  const seen = new Set<string>();

  const flush = () => {
    if (!current || !section || section.skip) { current = null; return; }
    const body = clip(flattenMarkdown(current.lines.join('\n')));
    if (body) {
      let id = `${doc.name}/${slugify(current.title)}`;
      for (let n = 2; seen.has(id); n++) id = `${doc.name}/${slugify(current.title)}-${n}`;
      seen.add(id);
      articles.push({ id, title: current.title, guide, body });
    }
    current = null;
  };

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h2) {
      flush();
      section = { heading: h2[1], title: cleanHeading(h2[1]), skip: skip.has(h2[1].trim()) };
      current = { title: section.title, lines: [] };
    } else if (h3 && section) {
      flush();
      current = { title: `${section.title}: ${cleanHeading(h3[1])}`, lines: [] };
    } else if (current && !/^#\s/.test(line)) {
      current.lines.push(line);
    }
  }
  flush();
  return articles;
}

export function parseHelpDocs(docs: readonly HelpDoc[]): HelpArticle[] {
  return docs.flatMap(parseHelpDoc);
}

/** The docs the articles are built from, and the operator sections left out. */
export const HELP_SOURCES: readonly { file: string; skip?: readonly string[] }[] = [
  { file: 'docs/user-guide.md', skip: ['#', '1. What works today, and what is still required', '2. Start locally and create the first real account'] },
  { file: 'docs/agent-knowledge-base.md' },
  { file: 'docs/quick-reply-actions.md' },
  { file: 'docs/whatsapp-connection-troubleshooting.md', skip: ['Where the mapping lives'] },
];

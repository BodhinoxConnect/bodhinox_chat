// Khaga Support help articles: the docs flatten into plain-text articles (operator sections left
// out), help-articles.json stays in step with the docs, and the keyword search ranks the right one.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP_SOURCES, flattenMarkdown, parseHelpDoc, parseHelpDocs, slugify } from './help-parse';
import { HELP_ARTICLES, PAGE_HELP, helpArticle, helpForPage, helpTokens, parseHelpQuery, searchHelp } from './help';

const DOC = [
  '# Demo guide',
  '',
  'Intro text for operators.',
  '',
  '## 1. Start locally',
  'Set `DATABASE_URL` in .env.local.',
  '',
  '## 2. Connect **WhatsApp**',
  'Open [Settings](../settings.md) → WhatsApp and paste the *Phone number ID*.',
  '',
  '| Field | Where |',
  '| --- | --- |',
  '| WABA ID | Meta Business Suite |',
  '',
  '## 3. Store',
  'Store intro.',
  '### Orders',
  'Orders list.',
  '### Orders',
  'Second orders section.',
].join('\n');

describe('help article parsing', () => {
  const articles = parseHelpDoc({ name: 'demo', markdown: DOC, skip: ['#', '1. Start locally'] });

  it('leaves out the skipped introduction and sections', () => {
    expect(articles.map((a) => a.title)).toEqual(['Connect WhatsApp', 'Store', 'Store: Orders', 'Store: Orders']);
    expect(JSON.stringify(articles)).not.toContain('DATABASE_URL');
    expect(JSON.stringify(articles)).not.toContain('Intro text for operators');
  });

  it('flattens links, emphasis, code and tables to plain text', () => {
    expect(articles[0]).toMatchObject({ id: 'demo/connect-whatsapp', guide: 'Demo guide' });
    expect(articles[0].body).toBe('Open Settings → WhatsApp and paste the Phone number ID.\n\nField · Where\nWABA ID · Meta Business Suite');
    expect(flattenMarkdown('> Note: `npm run worker`\n```\ncode\n```')).toBe('Note: npm run worker\ncode');
  });

  it('leaves no tag when taking one out joins the pieces of another', () => {
    expect(flattenMarkdown('a <<b>x>script> b')).not.toMatch(/<[^>]+>/);
  });
  it('joins the lines a doc wraps, and keeps list items and fences apart', () => {
    expect(flattenMarkdown('Open **Business\n  context** now.\n- One\n  more\n- Two\n\nNext.')).toBe('Open Business context now.\n- One more\n- Two\n\nNext.');
  });

  it('gives every article a unique stable id', () => {
    expect(articles.map((a) => a.id)).toEqual(['demo/connect-whatsapp', 'demo/store', 'demo/store-orders', 'demo/store-orders-2']);
    expect(slugify('Payments → Exceptions (admins)')).toBe('payments-exceptions-admins');
  });

  it('keeps an introduction that is not skipped', () => {
    const intro = parseHelpDoc({ name: 'kb', markdown: '# Give the agent knowledge\n\nOpen **Agents**.\n\n## More\nText.' });
    expect(intro.map((a) => [a.id, a.title, a.body])).toEqual([
      ['kb/give-the-agent-knowledge', 'Give the agent knowledge', 'Open Agents.'], ['kb/more', 'More', 'Text.'],
    ]);
  });
});

describe('help-articles.json', () => {
  it('matches the docs (run npx tsx scripts/build-help-articles.ts after editing them)', () => {
    const root = path.resolve(__dirname, '../../..');
    const built = parseHelpDocs(HELP_SOURCES.map((s) => ({
      name: path.basename(s.file, '.md'), markdown: readFileSync(path.join(root, s.file), 'utf8'), skip: s.skip,
    })));
    expect(HELP_ARTICLES).toEqual(built);
  });

  it('carries no local-setup or secret-handling sections', () => {
    const titles = HELP_ARTICLES.map((a) => a.title);
    expect(titles).not.toContain('Start locally and create the first real account');
    expect(titles).not.toContain('What works today, and what is still required');
    expect(new Set(HELP_ARTICLES.map((a) => a.id)).size).toBe(HELP_ARTICLES.length);
    expect(JSON.stringify(HELP_ARTICLES)).not.toMatch(/wacrm|src\/lib/i);
  });

  it('offers only articles that exist for a page, and none for an unknown one', () => {
    for (const ids of Object.values(PAGE_HELP)) for (const id of ids) expect(helpArticle(id)?.id).toBe(id);
    expect(helpForPage('ads').map((a) => a.title)).toEqual(['Click-to-WhatsApp ads']);
    expect(helpForPage('constructor')).toEqual([]);
    expect(helpForPage('nope')).toEqual([]);
  });

  it('still opens an article by the id older conversations saved', () => {
    expect(helpArticle('whatsapp-connection-troubleshooting/common-causes-and-what-wacrm-shows-access-token-expired-or-invalid-code-190')?.title)
      .toMatch(/Access token expired/);
  });
});

describe('help search', () => {
  it('finds the article a member would need', () => {
    expect(searchHelp('How do I connect WhatsApp Cloud API?')[0]?.article.id).toBe('user-guide/connect-the-official-whatsapp-cloud-api');
    expect(searchHelp('access token expired code 190')[0]?.article.title).toMatch(/Access token expired/);
    expect(searchHelp('invite a teammate to my team').length).toBeGreaterThan(0);
  });

  it('returns nothing for empty, stop-word-only or unrelated queries', () => {
    expect(searchHelp('')).toEqual([]);
    expect(searchHelp('how is it the')).toEqual([]);
    expect(searchHelp('qwertyuiop zxcvbnm')).toEqual([]);
  });

  it('folds plurals and accents in its words', () => {
    expect(helpTokens('Templates CAFÉ glass')).toEqual(['template', 'cafe', 'glass']);
  });

  it('looks up an article by id and bounds a query', () => {
    expect(helpArticle(HELP_ARTICLES[0].id)).toBe(HELP_ARTICLES[0]);
    expect(helpArticle('nope')).toBeNull();
    expect(parseHelpQuery('  reset   password ')).toBe('reset password');
    expect(parseHelpQuery('')).toBeNull();
    expect(parseHelpQuery('x'.repeat(201))).toBeNull();
  });
});

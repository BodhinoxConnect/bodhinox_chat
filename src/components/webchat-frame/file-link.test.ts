// v1.2-w5: which file links the chat frame uses, when it renews them, and what a visitor may attach.
import { describe, expect, it } from 'vitest';
import { fileNameHeader, fileProblem, linkExpired, parseFile, staleFileId } from './file-link';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const ID = '33333333-3333-4333-8333-333333333333';
const link = (e: number, origin = 'https://app.test') => `${origin}/api/public/webchat/${KEY}/media/${ID}?e=${e}&s=x`;
const NOW = 1_800_000_000_000;
const s = NOW / 1000;

describe('file links', () => {
  it('takes only links to the visitor media route', () => {
    const file = (url: unknown) => parseFile({ url, name: 'a.pdf', mime: 'application/pdf' });
    expect(file(link(s))?.name).toBe('a.pdf');
    for (const url of ['javascript:alert(1)', 'https://app.test/other', 'data:text/html,x', `https://u:p@app.test/api/public/webchat/${KEY}/media/${ID}`, 5, undefined])
      expect(file(url)).toBeNull();
    expect(parseFile(null)).toBeNull();
    expect(parseFile({ url: link(s), name: 5, mime: 'x' })).toBeNull();
  });

  it('knows an expired link and picks the next file to renew, at most once a minute each', () => {
    expect(linkExpired(link(s + 10), NOW)).toBe(false);
    expect(linkExpired(link(s + 10), NOW, 60_000)).toBe(true);
    expect(linkExpired(link(s), NOW)).toBe(true);
    expect(linkExpired('https://app.test/x', NOW)).toBe(true);
    const file = (url: string | null) => ({ url, name: 'a', mime: 'image/png' });
    const items = [{ id: 'text' }, { id: 'fresh', file: file(link(s + 900)) }, { id: null, file: file(null) }, { id: 'old', file: file(link(s + 30)) },
      { id: 'unlinked', file: file(null) }];
    expect(staleFileId(items, NOW, new Map())).toBe('old');
    expect(staleFileId(items, NOW, new Map([['old', NOW - 1000]]))).toBe('unlinked');
    expect(staleFileId(items, NOW, new Map([['old', NOW - 1000], ['unlinked', NOW]]))).toBeNull();
    expect(staleFileId(items, NOW, new Map([['old', NOW - 60_000]]))).toBe('old');
  });

  it('checks a picked file and encodes its name', () => {
    expect(fileProblem({ type: 'image/png', size: 10 })).toBeNull();
    expect(fileProblem({ type: '', size: 10 })).toBeNull();
    expect(fileProblem({ type: 'text/html', size: 10 })).toBe('fileType');
    expect(fileProblem({ type: 'image/png', size: 0 })).toBe('fileType');
    expect(fileProblem({ type: 'image/png', size: 5 * 1024 * 1024 + 1 })).toBe('fileTooLarge');
    expect(fileNameHeader('a b.png')).toBe('a%20b.png');
    expect(fileNameHeader(`${'\u{1F600}'.repeat(200)}.pdf`)!.length).toBeLessThanOrEqual(1024);
    expect(fileNameHeader('\ud800')).toBeNull();
  });
});

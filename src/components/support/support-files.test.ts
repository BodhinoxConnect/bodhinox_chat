// Khaga Support composer limits (plan §3) and the ticket chip states (plan §12.5).
import { describe, expect, it } from 'vitest';
import { checkFiles, formatBytes, ticketChip } from './support-files';

const MB = 1024 * 1024;
const f = (name: string, size: number, type = '') => ({ name, size, type });

describe('checkFiles', () => {
  it('takes allowed types and refuses svg, html, scripts, archives and executables', () => {
    const r = checkFiles([], [
      f('shot.png', MB, 'image/png'), f('log.txt', 10), f('sheet.xlsx', MB), f('clip.mp4', MB, 'video/mp4'),
      f('logo.svg', 10, 'image/svg+xml'), f('page.html', 10, 'text/html'), f('a.js', 10), f('x.zip', 10), f('setup.exe', 10),
    ]);
    expect(r.accepted.map((x) => x.name)).toEqual(['shot.png', 'log.txt', 'sheet.xlsx', 'clip.mp4']);
    expect(r.refused.map((x) => [x.file.name, x.reason])).toEqual([
      ['logo.svg', 'type'], ['page.html', 'type'], ['a.js', 'type'], ['x.zip', 'type'], ['setup.exe', 'type'],
    ]);
  });

  it('refuses a file over 10 MB or an empty one', () => {
    const r = checkFiles([], [f('big.pdf', 10 * MB + 1), f('empty.txt', 0), f('ok.pdf', 10 * MB)]);
    expect(r.refused.map((x) => x.reason)).toEqual(['too_large', 'too_large']);
    expect(r.accepted.map((x) => x.name)).toEqual(['ok.pdf']);
  });

  it('holds 5 files and 25 MB per message, counting files already on it', () => {
    expect(checkFiles([MB, MB, MB], [f('4.pdf', MB), f('5.pdf', MB), f('6.pdf', MB)]).refused.map((x) => [x.file.name, x.reason]))
      .toEqual([['6.pdf', 'too_many']]);
    const total = checkFiles([9 * MB, 9 * MB], [f('a.pdf', 8 * MB), f('b.pdf', 6 * MB)]);
    // 18 + 8 is over 25 MB; 18 + 6 still fits.
    expect(total.refused.map((x) => [x.file.name, x.reason])).toEqual([['a.pdf', 'total']]);
    expect(total.accepted.map((x) => x.name)).toEqual(['b.pdf']);
    expect(checkFiles([9 * MB, 9 * MB], [f('c.pdf', 7 * MB)]).accepted).toHaveLength(1);
  });

  it('formats sizes', () => {
    expect(formatBytes(12)).toBe('12 B');
    expect(formatBytes(340 * 1024)).toBe('340 KB');
    expect(formatBytes(1.25 * MB)).toBe('1.3 MB');
    expect(formatBytes(25 * MB)).toBe('25 MB');
  });
});

describe('ticketChip', () => {
  const c = (ticketStatus: Parameters<typeof ticketChip>[0]['ticketStatus'], assigneeName: string | null = null, ticketKey: string | null = 'CS-0042') =>
    ticketChip({ ticketKey, ticketStatus, assigneeName });

  it('is absent until the support app has queued the ticket', () => {
    expect(c(null)).toBeNull();
    expect(c('open', 'Asha', null)).toBeNull();
  });

  it('In queue, Assigned, Waiting on you, Resolved', () => {
    expect(c('new')).toBe('queue');
    expect(c('open')).toBe('queue');
    expect(c('open', 'Asha')).toBe('assigned');
    expect(c('on_hold', 'Asha')).toBe('assigned');
    expect(c('pending', 'Asha')).toBe('waiting');
    expect(c('solved', 'Asha')).toBe('resolved');
    expect(c('closed')).toBe('resolved');
  });
});

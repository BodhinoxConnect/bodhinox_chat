import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ saved: [] as { blob: Blob; file: string }[] }));
vi.mock('@/components/analytics/insights/csv', () => ({ saveBlob: (blob: Blob, file: string) => { h.saved.push({ blob, file }); } }));

import type { CardFilter, Dashboard } from '@/lib/analytics/explore/dashboard';
import { newCard } from '@/lib/analytics/explore/dashboard-ops';
import { fileNameOf, fromFileText, readDashboardFile, saveDashboardFile, toFileText } from './board-file';

const ANU = '5f0c1a7e-0000-4000-8000-000000000001';
const member: CardFilter = { group: 'member', values: [{ key: ANU, name: 'Anu Rao' }] };
const channel: CardFilter = { group: 'channel', values: [{ key: 'whatsapp', name: 'WhatsApp' }] };
const board: Dashboard = {
  id: 'd1', name: 'Sales', where: [member, channel], color: 3, locked: true, bookmarks: [], updatedAt: '2026-01-01T00:00:00.000Z',
  cards: [newCard('c1', { where: [channel, member] }), newCard('c2', { x: 8, where: [member] })],
};
const fileOf = (text: string) => new File([text], 'x.json');

describe('a dashboard as a file', () => {
  it('reads back as it was, without the filters by member', () => {
    expect(fromFileText(toFileText(board))).toEqual({
      ...board, where: [channel], cards: [{ ...board.cards[0], where: [channel] }, { ...board.cards[1], where: [] }],
    });
  });

  it('says nothing about a member anywhere, and leaves the dashboard itself alone', () => {
    const text = toFileText(board);
    expect(text).not.toContain(ANU);
    expect(text).not.toContain('Anu');
    expect(board.where).toEqual([member, channel]);
  });

  it('leaves members and the WhatsApp number out of its bookmarks too', () => {
    const inside = (filter: CardFilter) => [{ filter, to: 'channel' as const }];
    const view = { range: { preset: '7d' as const }, channel: '' as const, number: 'n1', compare: true, where: [member, channel], steps: { c1: inside(member), c2: inside({ group: 'day', values: [{ key: '2026-01-05', name: 'Mon' }] }) } };
    const text = toFileText({ ...board, bookmarks: [{ id: 'b1', name: 'Week', view }] });
    expect(text).not.toContain(ANU);
    expect(fromFileText(text)?.bookmarks[0].view).toMatchObject({ number: '', where: [channel], steps: { c2: view.steps.c2 } });
    expect(Object.keys(fromFileText(text)!.bookmarks[0].view.steps)).toEqual(['c2']);
  });

  it('saves under the name of the dashboard', async () => {
    saveDashboardFile(board);
    const { blob, file } = h.saved.at(-1)!;
    expect(file).toBe('Sales.dashboard.json');
    expect(JSON.parse(await blob.text())).toMatchObject({ kind: 'bodhinox-dashboard', v: 1, dashboard: { name: 'Sales', color: 3 } });
  });

  it('keeps names in any script and drops what a file name cannot hold', () => {
    expect(fileNameOf('बिक्री 2026')).toBe('बिक्री 2026.dashboard.json');
    expect(fileNameOf('../a/b: c?')).toBe('a b c.dashboard.json');
    expect(fileNameOf('??')).toBe('dashboard.dashboard.json');
  });
});

describe('readDashboardFile', () => {
  it('reads a saved file', async () => {
    expect((await readDashboardFile(fileOf(toFileText(board))))?.name).toBe('Sales');
  });

  it('answers null for anything else', async () => {
    const dashboard = { ...board };
    const bad = [
      '', 'x', 'null', '[]', '1', '{}', toFileText(board).slice(0, -1),
      JSON.stringify(dashboard), JSON.stringify({ kind: 'other', v: 1, dashboard }), JSON.stringify({ kind: 'bodhinox-dashboard', v: 2, dashboard }),
      JSON.stringify({ kind: 'bodhinox-dashboard', v: 1 }), JSON.stringify({ kind: 'bodhinox-dashboard', v: 1, dashboard: { ...board, cards: 'x' } }),
    ];
    for (const text of bad) expect(await readDashboardFile(fileOf(text)), text.slice(0, 60)).toBeNull();
  });

  it('does not open a file over 300 KB', async () => {
    expect(await readDashboardFile(fileOf(toFileText(board) + ' '.repeat(300 * 1024)))).toBeNull();
  });

  it('does not throw when the file cannot be read', async () => {
    const gone = { size: 10, text: () => Promise.reject(new Error('gone')) } as unknown as File;
    expect(await readDashboardFile(gone)).toBeNull();
  });
});

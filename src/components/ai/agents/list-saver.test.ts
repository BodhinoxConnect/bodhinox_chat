import { expect, it, vi } from 'vitest';
import { listSaver } from './list-saver';

type Row = { id: string; note: string };
const rows: Row[] = [{ id: 'a', note: '' }, { id: 'b', note: '' }];
const note = (id: string, text: string) => (list: readonly Row[]) => list.map((r) => (r.id === id ? { ...r, note: text } : r));
const remove = (id: string) => (list: readonly Row[]) => list.filter((r) => r.id !== id);

it('a removal right after an edit is not lost: the last save has both, one save at a time', async () => {
  let open = 0;
  const put = vi.fn(async (list: readonly Row[]) => { expect(++open).toBe(1); await Promise.resolve(); open -= 1; return list; });
  const change = listSaver(rows, put, vi.fn());
  void change(note('a', 'prices'));
  await change(remove('b'));
  expect(put.mock.calls.map(([list]) => list)).toEqual([[{ id: 'a', note: 'prices' }, rows[1]], [{ id: 'a', note: 'prices' }]]);
});

it('saves nothing when nothing changed', async () => {
  const put = vi.fn();
  await listSaver(rows, put, vi.fn())(note('a', ''));
  expect(put).not.toHaveBeenCalled();
});

it('after a failed save the next change starts from the last saved list', async () => {
  const put = vi.fn(async (list: readonly Row[]) => list).mockRejectedValueOnce(new Error('down'));
  const refused = vi.fn();
  const change = listSaver(rows, put, refused);
  await change(remove('a'));
  expect(refused).toHaveBeenCalledTimes(1);
  await change(note('b', 'menu'));
  expect(put.mock.calls.at(-1)![0]).toEqual([rows[0], { id: 'b', note: 'menu' }]);
});

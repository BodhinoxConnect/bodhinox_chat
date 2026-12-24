import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { holdPictures } from './picture-holds';

const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
beforeEach(() => { vi.useFakeTimers(); revoke.mockClear(); });
afterEach(() => vi.useRealTimers());

it('releases a picture once nobody shows it: the card and the Add ad window share one address', () => {
  const card = holdPictures(['blob:a']);
  const window = holdPictures(['blob:a', 'https://cdn.example.com/b.png']);
  card();
  card();
  vi.runAllTimers();
  expect(revoke).not.toHaveBeenCalled();
  window();
  vi.runAllTimers();
  expect(revoke.mock.calls).toEqual([['blob:a']]);
});

it('keeps a picture that is let go and held again at once, as React does', () => {
  holdPictures(['blob:c'])();
  const again = holdPictures(['blob:c']);
  vi.runAllTimers();
  expect(revoke).not.toHaveBeenCalled();
  again();
  vi.runAllTimers();
  expect(revoke).toHaveBeenCalledTimes(1);
});

import { expect, it } from 'vitest';
import { autoHideReason } from './comment-auto-hide';

it('checks the link before the words, and names only the reason', () => {
  expect(autoHideReason('spam at bit.ly/x', { links: true, words: ['spam'] })).toBe('link');
  expect(autoHideReason('spam at bit.ly/x', { links: false, words: ['spam'] })).toBe('word');
  expect(autoHideReason('SPAM', { links: true, words: ['spam'] })).toBe('word');
});

it('hides nothing while both rules are off, or for a clean comment', () => {
  expect(autoHideReason('spam at bit.ly/x', { links: false, words: [] })).toBeNull();
  expect(autoHideReason('lovely', { links: true, words: ['spam'] })).toBeNull();
});

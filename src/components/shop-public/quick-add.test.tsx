import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { QuickAddButton } from './quick-add';

const draw = (rest: Partial<Parameters<typeof QuickAddButton>[0]>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}><QuickAddButton label="Add" addedLabel="Added" result={null} onAdd={() => {}} {...rest} /></NextIntlClientProvider>);

describe('a full cart at the quick add', () => {
  it('is a line of its own under a button with words, where no card cuts it off', () => {
    const html = draw({ result: 'full' });
    expect(html).toMatch(/^<button type="button" aria-label="Add" class="flex [^"]*">.*<\/button><p aria-hidden="true"[^>]*>Nothing was added[^<]*<\/p>$/);
    expect(html).not.toContain('absolute');
    expect(draw({})).not.toContain('<p ');
  });
  it('is a few words over the card at a round button: under it from its own edge, or before it', () => {
    const note = (side?: 'left' | 'right' | 'before') => /<span aria-hidden="true" class="(absolute [^"]*)">No more can be added\./.exec(draw({ result: 'full', round: true, note: side }))?.[1] ?? '';
    expect(note('left')).toMatch(/ w-28 .* left-0 top-full/);
    expect(note('right')).toMatch(/ w-28 .* right-0 top-full/);
    expect(note('before')).toContain('right-full');
    expect(draw({ result: 'full', round: true })).not.toContain('<p ');
  });
  it('is said once, in full', () => {
    for (const round of [true, false]) expect(draw({ result: 'full', round }).split('aria-live="polite">Nothing was added').length - 1).toBe(1);
  });
});

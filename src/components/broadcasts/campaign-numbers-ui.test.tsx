import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import messages from '../../../messages/en.json';
import type { NumberChoice } from '@/lib/broadcasts/several-numbers-flag';
import type { WhatsAppNumberDto } from '@/components/settings/numbers/use-whatsapp-numbers';
import type { CampaignNumbersView } from '@/lib/broadcasts/number-choice';
import { canMove } from './campaign-numbers-card';
import { CampaignNumbersField, chosenNumbers, sharedNumbers } from './campaign-numbers-field';

type Num = WhatsAppNumberDto & { accessible?: boolean };
const number = (id: string, over: Partial<Num> = {}) => ({ id, display_name: `Shop ${id}`, phone_number_id: id, waba_id: 'w1', status: 'connected', removed: false, is_default: id === 'a', accessible: true, ...over }) as Num;
const a = number('a'), b = number('b'), c = number('c');
const show = (value: NumberChoice | null, usable: Num[] = [a, b, c], people: { id: string; people: number }[] | null = null) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <CampaignNumbersField value={value} onChange={() => {}} usable={usable} people={people} />
    </NextIntlClientProvider>,
  ).split(/<[^>]+>/).join(' ');

it('the campaign page offers to move people only while nothing sends to them (backlog 74)', () => {
  const people = { id: 'a', people: 4, waiting: 2, works: true };
  const view = (active: boolean, targets = ['a', 'b']): CampaignNumbersView => ({ mode: 'split', numbers: [people], targets, active });
  const at = (status: 'sending' | 'paused' | 'scheduled', active = false, over = {}) => canMove({ ...people, ...over }, view(active), { status });
  expect(at('sending', true)).toBe(false);
  // Held, waiting or an old stall; a number that does not work; paused; not started.
  expect([at('sending'), at('sending', true, { works: false }), at('paused'), at('scheduled')]).toEqual([true, true, true, true]);
  expect([at('paused', false, { waiting: 0 }), canMove(people, view(false, ['a']), { status: 'paused' }), canMove(people, view(false), { status: 'paused', pause_reason: 'offer_ended' })]).toEqual([false, false, false]);
});

describe('several numbers in the wizard (backlog 74)', () => {
  it('offers only connected numbers of the main number\'s account that the member may send from', () => {
    const others = [number('d', { waba_id: 'w2' }), number('e', { removed: true }), number('f', { status: 'disconnected' }), number('g', { accessible: false }), number('h', { waba_id: null })];
    expect(sharedNumbers([b, ...others, a, c], a).map((n) => n.id)).toEqual(['a', 'b', 'c']);
    for (const main of [undefined, number('a', { waba_id: null }), number('a', { accessible: false }), number('a', { removed: true })]) expect(sharedNumbers([a, b], main)).toEqual([]);
  });

  it('always sends the main number along and leaves out numbers that cannot be used', () => {
    expect(chosenNumbers({ mode: 'split', ids: ['b', 'gone'] }, [a, b, c])).toEqual({ mode: 'split', ids: ['a', 'b'] });
    expect(chosenNumbers({ mode: 'split', ids: ['a'] }, [a, b, c])).toBeNull();
    expect(chosenNumbers({ mode: 'own' }, [a])).toEqual({ mode: 'own' });
    expect([chosenNumbers({ mode: 'own' }, []), chosenNumbers(null, [a, b])]).toEqual([null, null]);
  });

  it('says that splitting does not raise Meta\'s limit, how many people each number gets, and what is missing', () => {
    expect(show(null)).not.toContain('daily limit: Meta counts');
    const split = show({ mode: 'split', ids: ['a', 'b'] }, [a, b, c], [{ id: 'a', people: 4 }, { id: 'b', people: 1 }]);
    for (const text of ['do not raise Meta', 'Shop a', '4 people', 'Shop b', '1 person', 'Shop c']) expect(split).toContain(text);
    expect(split).not.toContain('Choose at least one more number');
    expect(show({ mode: 'split', ids: [] })).toContain('Choose at least one more number');
    expect(show({ mode: 'own' }, [])).toContain('cannot share a campaign');
    const own = show({ mode: 'own' }, [a, b, c], [{ id: 'b', people: 2 }]);
    expect(own).toContain('Everyone else gets it from Shop a');
    expect(own).not.toContain('Shop c');
  });
});

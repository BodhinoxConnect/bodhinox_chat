import { expect, it } from 'vitest';
import { formAlertKind, ratingFields, ratingOf } from './alerts';
import { formAlertsEnabled } from './alerts-flag';
import type { FormDefinition } from './types';

const options = (...titles: string[]) => titles.map((title, i) => ({ id: `o${i}`, title }));
const definition: FormDefinition = { version: 1, screens: [{ id: 'MAIN', title: 'T', button_label: 'Send', fields: [
  { id: 'score', type: 'number', label: 'Score' },
  { id: 'stars', type: 'radio', label: 'Stars', options: options('1 star', '2 stars', '5 - Very good') },
  { id: 'mood', type: 'radio', label: 'Mood', options: options('Good', '2 bad') },
  { id: 'many', type: 'checkboxes', label: 'Many', options: options('1', '2') },
  { id: 'words', type: 'short_text', label: 'Words' },
] }] };

it('is on only for exactly "true"', () => {
  for (const value of [undefined, '', 'TRUE', '1']) expect(formAlertsEnabled({ FORM_ALERTS_ENABLED: value })).toBe(false);
  expect(formAlertsEnabled({ FORM_ALERTS_ENABLED: 'true' })).toBe(true);
});

it('offers number questions and single choices whose options all start with a number', () => {
  expect(ratingFields(definition).map((f) => f.id)).toEqual(['score', 'stars']);
});

it('reads the rating of an answer, and none from anything that is not one', () => {
  expect(ratingOf(definition, 'score', { score: '0' })).toBe(0);
  expect(ratingOf(definition, 'score', { score: 7.5 })).toBe(7.5);
  expect(ratingOf(definition, 'stars', { stars: 'o2' })).toBe(5);
  for (const score of ['', ' ', 'bad', true, ['1']]) expect(ratingOf(definition, 'score', { score })).toBeNull();
  expect(ratingOf(definition, 'score', {})).toBeNull();
  expect(ratingOf(definition, 'stars', { stars: 'gone' })).toBeNull();
  expect(ratingOf(definition, 'mood', { mood: 'o1' })).toBeNull();
  expect(ratingOf(definition, 'deleted', { deleted: '1' })).toBeNull();
});

it('names a low rating before a submission, and alerts for a low rating with the switch off', () => {
  const form = { alert_on: false, alert_rating_field: 'score', alert_rating_max: 3, definition };
  expect(formAlertKind(form, { score: '3' })).toBe('low');
  expect(formAlertKind(form, { score: '4' })).toBeNull();
  expect(formAlertKind({ ...form, alert_on: true }, { score: '4' })).toBe('filled');
  expect(formAlertKind({ ...form, alert_on: true }, { score: '1' })).toBe('low');
  expect(formAlertKind({ ...form, alert_on: true, alert_rating_field: null, alert_rating_max: null }, { score: '1' })).toBe('filled');
});

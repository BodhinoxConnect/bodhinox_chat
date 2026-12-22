// The Buy button's amount is saved on every keystroke: text that is not clearly one amount must not leave the
// amount read a keystroke earlier ("12" of "12,50"). 0 is refused when the flow is published.
import { isValidElement, type ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => [initial, () => {}];
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { BuyButtonFields } from './ig-card-form';

it('saves no amount while the typed one is unclear', () => {
  const onChange = vi.fn();
  const form = BuyButtonFields({ id: 'buy', amountMinor: 0, currency: 'INR', onChange }) as ReactElement<{ children: ReactElement<{ id: string; onChange: (e: unknown) => void }>[] }>;
  const amount = form.props.children.find((child) => isValidElement(child) && child.props.id === 'buy-amount')!;
  for (const value of ['12', '12,', '12,5', '12,50', '12.50', '1,250.00']) amount.props.onChange({ target: { value } });
  expect(onChange.mock.calls).toEqual([[1200, 'INR'], [0, 'INR'], [0, 'INR'], [0, 'INR'], [1250, 'INR'], [125000, 'INR']]);
});

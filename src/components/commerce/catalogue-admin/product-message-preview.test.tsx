import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ account: { name: 'Acme Store' } }) }));

import { ProductMessagePreview } from './product-message-preview';
import { emptyForm, freshRow, type ProductFormState } from './product-form-state';

const render = (form: ProductFormState, currency: string | null = 'INR') =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <ProductMessagePreview form={form} currency={currency} />
    </NextIntlClientProvider>,
  );

describe('ProductMessagePreview', () => {
  it('draws the unsaved product as a chat bubble: photo, name, price, was-price, description and View', () => {
    const row = { ...freshRow({}), price: '499', compareAt: '799' };
    const html = render({
      ...emptyForm(), name: 'Blue mug', description: 'Holds 350 ml.',
      images: [{ url: 'https://cdn.example.com/mug.jpg', display: 'https://cdn.example.com/mug.jpg' }], rows: [row],
    });
    expect(html).toContain('Acme Store');
    expect(html).toContain('Blue mug');
    expect(html).toContain('Holds 350 ml.');
    expect(html).toMatch(/₹\s?499/);
    expect(html).toMatch(/<s[^>]*>₹\s?799/);
    expect(html).toContain('src="https://cdn.example.com/mug.jpg"');
    expect(html).toContain('Commerce.catalogue.form.previewView');
  });

  it('shows a placeholder name and no price before anything is typed', () => {
    const html = render(emptyForm());
    expect(html).toContain('Commerce.catalogue.form.previewName');
    expect(html).not.toContain('₹');
    expect(html).not.toContain('<img');
  });

  it('shows a price range across variants and no was-price', () => {
    const html = render({ ...emptyForm(), name: 'Tee', rows: [{ ...freshRow({}), price: '199', compareAt: '999' }, { ...freshRow({}), price: '499' }] });
    expect(html).toMatch(/₹\s?199(\.00)?\s–\s₹\s?499/);
    expect(html).not.toMatch(/<s[ >]/);
  });
});

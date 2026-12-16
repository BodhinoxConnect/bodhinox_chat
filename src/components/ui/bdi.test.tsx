import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { Bdi, Ltr } from './bdi';

it('isolates a name and drops its direction characters', () => {
  expect(renderToStaticMarkup(<Bdi className="x">{'Asha\u202E moc'}</Bdi>)).toBe('<bdi class="x">Asha moc</bdi>');
  expect(renderToStaticMarkup(<Bdi>{null}</Bdi>)).toBe('<bdi></bdi>');
});

it('keeps a phone number left to right', () => {
  expect(renderToStaticMarkup(<Ltr>+971 50 000 0000</Ltr>)).toBe('<bdi dir="ltr">+971 50 000 0000</bdi>');
});

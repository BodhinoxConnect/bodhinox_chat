import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { RulesMovingBanner } from './rules-moving-banner';

const render = (canAct: boolean) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <RulesMovingBanner canAct={canAct} />
  </NextIntlClientProvider>,
);

describe('RulesMovingBanner (V1 P3 row 10b)', () => {
  it('tells everyone Rules are moving into Flows, with the help on what moves where', () => {
    const html = render(false);
    expect(html).toContain('Rules are moving into Flows');
    expect(html).toContain('data-support-area="automation.rules-moving"');
    expect(html).toContain('data-testid="rules-moving-help"');
  });

  it('gives a viewer no action, and an agent the New flow link', () => {
    expect(render(false)).not.toContain('rules-moving-new-flow');
    const agent = render(true);
    expect(agent).toContain('data-testid="rules-moving-new-flow"');
    expect(agent).toContain('href="/automation"');
  });
});

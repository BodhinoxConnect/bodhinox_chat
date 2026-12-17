import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { InboxBanners, type InboxBannerRow } from './inbox-banners';

const row = (key: string, rank: InboxBannerRow['rank']): InboxBannerRow => ({
  key,
  rank,
  render: (trailing) => (
    <div data-row={key}>
      {key}
      {trailing}
    </div>
  ),
});

function render(rows: InboxBannerRow[]) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <InboxBanners rows={rows} />
    </NextIntlClientProvider>
  );
}

describe('InboxBanners', () => {
  it('renders nothing without banners', () => {
    expect(render([])).toBe('');
  });

  it('shows one banner and no "more" control when there is only one', () => {
    const html = render([row('setup', 2)]);
    expect(html).toContain('data-row="setup"');
    expect(html).not.toContain('data-inbox-banner-toggle');
  });

  it('shows the most urgent banner first and keeps the rest behind "N more"', () => {
    const html = render([row('setup', 2), row('attention', 1), row('blocked', 0)]);
    expect(html.match(/data-row=/g)).toHaveLength(1);
    expect(html).toContain('data-row="blocked"');
    expect(html).toMatch(/data-inbox-banner-toggle[^>]*>2 more/);
    expect(html).toContain('aria-expanded="false"');
  });

  it('keeps the given order among equally urgent banners', () => {
    const html = render([row('first', 0), row('second', 0)]);
    expect(html).toContain('data-row="first"');
    expect(html).toMatch(/>1 more/);
  });
});

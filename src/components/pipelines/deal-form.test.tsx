// The lead form's close date: an inline calendar (no browser date box) with a clear button.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ defaultCurrency: 'USD' }) }));

import { CloseDateField } from './deal-form';

const field = (props: Partial<React.ComponentProps<typeof CloseDateField>>, timeZone = 'UTC') =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone={timeZone} messages={{}} onError={() => {}}>
      <CloseDateField label="Expected close date" clearLabel="Clear date" value="" readOnly={false} onChange={() => {}} {...props} />
    </NextIntlClientProvider>
  );

describe('lead close date', () => {
  it('shows the picked day and a clear button', () => {
    const html = field({ value: '2027-03-09' });
    expect(html).toContain('Mar 9, 2027');
    expect(html).toContain('aria-label="Clear date"');
    expect(html).not.toContain('type="date"');
  });

  it('shows the same day whatever the workspace time zone', () => {
    expect(field({ value: '2027-03-09' }, 'America/Los_Angeles')).toContain('Mar 9, 2027');
    expect(field({ value: '2027-03-09' }, 'Pacific/Kiritimati')).toContain('Mar 9, 2027');
  });

  it('shows a dash and no clear button without a day', () => {
    const html = field({ value: '' });
    expect(html).toContain('—');
    expect(html).not.toContain('Clear date');
  });

  it('cannot be changed or cleared when read-only', () => {
    const html = field({ value: '2027-03-09', readOnly: true, defaultOpen: true });
    expect(html).not.toContain('Clear date');
    expect(html).toMatch(/id="deal-close"[^>]*disabled/);
    expect(html).toContain('aria-expanded="false"');
  });

  it('opens the month calendar under the row', () => {
    const closed = field({ value: '2027-03-09' });
    const open = field({ value: '2027-03-09', defaultOpen: true });
    expect(closed).toContain('aria-expanded="false"');
    expect(open).toContain('aria-expanded="true"');
    expect(open.length).toBeGreaterThan(closed.length + 500);
  });
});

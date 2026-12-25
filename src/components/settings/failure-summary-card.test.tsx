// Settings › Notifications: the admins' summary of failed automations choice (v1.3-d).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a' }) }));

import { authFetch } from '@/lib/auth/client';
import en from '../../../messages/en.json';
import { FailureSummaryGroup, loadFailureSummary, saveFailureSummaryCadence, type FailureSummaryView } from './failure-summary-card';

const markup = (view: FailureSummaryView | null, busy = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ FailureSummary: en.FailureSummary, UiKit: en.UiKit }}>
    <FailureSummaryGroup view={view} busy={busy} onChange={() => {}} />
  </NextIntlClientProvider>,
);

describe('failure summary card (v1.3-d)', () => {
  beforeEach(() => { vi.mocked(authFetch).mockReset(); });

  it('shows nothing while it cannot be read or to a member who cannot change it', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error: 'Not found' }, { status: 404 }));
    const off = await loadFailureSummary();
    expect(off).toBeNull();
    expect(markup(off)).toBe('');
    expect(markup({ cadence: 'daily', can_manage: false })).toBe('');
  });

  it('shows the saved choice', () => {
    const html = markup({ cadence: 'weekly', can_manage: true });
    expect(html).toContain('Send a summary');
    expect(html).toContain('Weekly');
    expect(html).not.toContain('Daily');
  });

  it('saves the choice, and throws (so the value stays) when it was not saved', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ cadence: 'weekly', can_manage: true }));
    expect(await saveFailureSummaryCadence('weekly')).toEqual({ cadence: 'weekly', can_manage: true });
    expect(vi.mocked(authFetch).mock.calls[0]).toEqual(['/api/account/failure-summary',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ cadence: 'weekly' }) })]);
    vi.mocked(authFetch).mockResolvedValueOnce(new Response('{}', { status: 500 }));
    await expect(saveFailureSummaryCadence('off')).rejects.toThrow();
  });
});

// Analytics > Conversations is as before while INBOX_REPORTS_ENABLED is off (backlog 318).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/components/analytics/insights/conversations-tab', () => ({ ConversationsTab: () => <i>present</i> }));
vi.mock('@/components/analytics/insights/inbox-reports', () => ({ InboxReports: () => <b>new</b> }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

it('adds the inbox reports only while the switch is exactly on, read per request', () => {
  for (const value of ['', '1', 'TRUE']) {
    vi.stubEnv('INBOX_REPORTS_ENABLED', value);
    expect(renderToStaticMarkup(Page())).toBe('<i>present</i>');
  }
  vi.stubEnv('INBOX_REPORTS_ENABLED', 'true');
  expect(renderToStaticMarkup(Page())).toBe('<i>present</i><b>new</b>');
  expect(dynamic).toBe('force-dynamic');
});

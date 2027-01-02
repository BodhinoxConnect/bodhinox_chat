// The web form editor keeps its Settings tab while another tab is open (backlog 186): the alerts card holds its own unsaved changes.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/flows/forms/use-pickers', () => ({ useCustomFields: () => [] }));
const card = vi.hoisted(() => ({ drawn: 0 }));
vi.mock('@/components/forms/form-alerts-card', () => ({ FormAlertsCard: () => { card.drawn += 1; return <p>alerts card</p>; } }));

import en from '../../../messages/en.json';
import type { WebForm } from './web-form-api';
import { WebFormBuilder } from './web-form-builder';

it('draws the alerts card, out of sight, while Build or Responses is open', () => {
  const form = {
    id: 'f', name: 'Contact us', status: 'live', updated_at: '2027-01-01T00:00:00Z', reminder_enabled: false, reminder_after_minutes: 60, reminder_text: null, after_submit: { type: 'message' },
    definition: { screens: [{ id: 'S', title: 'One', button_label: 'Send', fields: [] }] },
  } as unknown as WebForm;
  for (const initialTab of ['build', 'responses'] as const) {
    card.drawn = 0;
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><WebFormBuilder initialForm={form} url="https://x.test/f" canManage initialTab={initialTab} /></NextIntlClientProvider>);
    expect(card.drawn, initialTab).toBe(1);
    const panel = html.slice(0, html.indexOf('wf-name')).lastIndexOf('role="tabpanel"');
    expect(html.slice(html.lastIndexOf('<div', panel), html.indexOf('>', panel)), initialTab).toMatch(/\shidden(=|\s|$)/);
  }
});

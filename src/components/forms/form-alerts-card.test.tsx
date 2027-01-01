// Backlog 186 on screen: the alert settings of a form.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../messages/en.json';
import { alertRequest, FormAlertFields, keepAlertDraft } from './form-alerts-card';

const fields = [{ id: 'score', label: 'Score' }];
const view = (draft: Parameters<typeof alertRequest>[0], kind: 'whatsapp' | 'web' = 'whatsapp') => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><FormAlertFields kind={kind} draft={draft} fields={fields} disabled={false} onChange={() => {}} /></NextIntlClientProvider>);

it('asks for a limit only with a rating question, and says when it is wrong', () => {
  expect(view({ on: true, ratingField: '', ratingMax: '' })).not.toContain(en.FormAlerts.ratingMax);
  expect(view({ on: true, ratingField: 'score', ratingMax: '3' })).toContain(en.FormAlerts.ratingMax);
  expect(view({ on: true, ratingField: 'score', ratingMax: '3' })).not.toContain(en.FormAlerts.ratingMaxInvalid);
  expect(view({ on: true, ratingField: 'score', ratingMax: '300' })).toContain(en.FormAlerts.ratingMaxInvalid);
});

it('names who is told: the person with the chat only for a WhatsApp form', () => {
  const draft = { on: false, ratingField: '', ratingMax: '' };
  expect(view(draft)).toContain('the person who has the chat');
  expect(view(draft, 'web')).not.toContain('the person who has the chat');
});

it('keeps unsaved changes when the form is saved, without a rating question that is gone', () => {
  const saved = { on: false, ratingField: null, ratingMax: null, fields };
  const next = { ...saved, on: true, fields: [...fields, { id: 'new', label: 'New' }] };
  const unchanged = { on: false, ratingField: '', ratingMax: '' }, changed = { on: true, ratingField: 'score', ratingMax: '3' };
  expect(keepAlertDraft(null, next)).toEqual({ on: true, ratingField: '', ratingMax: '' });
  expect(keepAlertDraft({ saved, draft: unchanged }, next)).toEqual({ on: true, ratingField: '', ratingMax: '' });
  expect(keepAlertDraft({ saved, draft: changed }, next)).toEqual(changed);
  expect(keepAlertDraft({ saved, draft: changed }, { ...next, fields: [] })).toEqual({ on: true, ratingField: '', ratingMax: '' });
});

it('sends whole settings, and nothing with a limit that is none', () => {
  expect(alertRequest({ on: true, ratingField: '', ratingMax: '4' })).toEqual({ on: true, ratingField: null, ratingMax: null });
  expect(alertRequest({ on: false, ratingField: 'score', ratingMax: '0' })).toEqual({ on: false, ratingField: 'score', ratingMax: 0 });
  for (const ratingMax of ['', '101', '1.5', '-1', 'x']) expect(alertRequest({ on: true, ratingField: 'score', ratingMax })).toBeNull();
});

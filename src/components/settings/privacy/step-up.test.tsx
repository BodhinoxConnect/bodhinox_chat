// v1.4-r: a code that could not be sent because of a send limit is said clearly, in every language that has these texts.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { authFetch } from '@/lib/auth/client';
import { sendJson, useActionError, type ActionResult } from './step-up';

function ErrorLine({ result }: { result: ActionResult<unknown> }) {
  return <p>{useActionError()(result)}</p>;
}
const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const shown = (result: ActionResult<unknown>, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata"><ErrorLine result={result} /></NextIntlClientProvider>);
const refuse = (error: object) => vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error }, { status: 401 }));

it('tells a reached limit apart from a missing code', async () => {
  refuse({ code: 'mfa_required', message: 'x', method: 'whatsapp', sent: false, limited: true });
  const limited = await sendJson('/api/x', 'PUT', {});
  expect(limited).toMatchObject({ ok: false, code: 'mfa_required', limited: true });
  expect(shown(limited)).toContain('the limit for codes is reached');
  refuse({ code: 'mfa_required', message: 'x', method: 'whatsapp', sent: true });
  expect(shown(await sendJson('/api/x', 'PUT', {}))).toContain('Enter your authenticator or recovery code.');
  for (const locale of ['es', 'hi', 'ko', 'pt']) expect(shown(limited, locale)).toContain(messages(locale).Settings.privacy.errors.code_limit);
});

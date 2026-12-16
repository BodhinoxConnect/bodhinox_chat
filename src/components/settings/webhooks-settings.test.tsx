// v1.2-e: a webhook its receiver unsubscribed (HTTP 410) says so, not that deliveries kept failing.
import React from 'react';
import { readFileSync } from 'node:fs';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { WebhookDisabledNotice } from './webhooks-settings';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const notice = (reason: string | null) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><WebhookDisabledNotice date="1 Jan 2027" reason={reason} /></NextIntlClientProvider>);

it('tells an unsubscribed receiver from a failing one', () => {
  expect(notice('receiver_gone')).toContain('HTTP 410');
  expect(notice('receiver_gone')).not.toContain('24 hours');
  for (const reason of ['sustained_failure', null]) {
    expect(notice(reason)).toContain('24 hours');
    expect(notice(reason)).not.toContain('HTTP 410');
  }
});

// Settings › Channels › WhatsApp: quiet hours and the marketing limit (ie-a).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ canEdit: true, data: null as unknown }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canEdit }));
vi.mock('@/hooks/use-send-guard', () => ({ useSendGuard: () => h.data }));

import { SendGuardCard, sendGuardBody, sendGuardErrorText } from './send-guard-card';

const settings = { quiet_hours_enabled: true, quiet_start: '21:00', quiet_end: '09:00', weekly_marketing_limit: null };
const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}><SendGuardCard /></NextIntlClientProvider>,
);
const input = (html: string, id: string) => html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] ?? '';

beforeEach(() => {
  h.canEdit = true;
  h.data = { settings, defaults: settings, limits: { weekly_max: 50 }, time_zone: 'Asia/Kolkata', quiet_now: false };
});

it('shows nothing while the switch is off', () => {
  h.data = null;
  expect(render()).toBe('');
});

it('lets an admin edit and save', () => {
  const html = render();
  expect(html).toContain('id="send-guard"');
  expect(input(html, 'send-guard-from')).toContain('value="21:00"');
  expect(input(html, 'send-guard-until')).toContain('value="09:00"');
  expect(input(html, 'send-guard-limit')).toMatch(/value=""/);
  expect(input(html, 'send-guard-limit')).not.toContain('disabled=""');
  expect(html).toContain('<button');
  expect(html).not.toContain('adminOnly');
});

it('shows every other member the values only', () => {
  h.canEdit = false;
  const html = render();
  for (const id of ['send-guard-from', 'send-guard-until', 'send-guard-limit']) expect(input(html, id)).toContain('disabled=""');
  expect(html).toContain('adminOnly');
  expect(html).not.toContain('>save<');
});

it('saves an empty limit as no limit', () => {
  expect(sendGuardBody(settings, ' ')).toEqual(settings);
  expect(sendGuardBody(settings, '3')).toEqual({ ...settings, weekly_marketing_limit: 3 });
});

it('names the time that is missing', () => {
  expect(sendGuardErrorText('missing_quiet_start')).toEqual({ key: 'missingTime', field: 'from' });
  expect(sendGuardErrorText('missing_quiet_end')).toEqual({ key: 'missingTime', field: 'until' });
  expect(sendGuardErrorText('invalid_quiet_hours')).toEqual({ key: 'invalidQuietHours' });
  expect(sendGuardErrorText(undefined)).toEqual({ key: 'saveFailed' });
});

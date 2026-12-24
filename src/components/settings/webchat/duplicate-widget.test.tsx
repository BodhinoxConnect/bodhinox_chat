// v1.2-w7: the Duplicate button of the General tab hands the copy to the list, or shows why it could not.
// Rendered statically, with the Button replaced by a recorder so its click handler can be called;
// e2e/webchat.spec.ts checks that the copy is the widget shown afterwards.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

const h = vi.hoisted(() => ({ buttons: [] as Array<Record<string, unknown>>, send: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/components/ui/button', () => ({ Button: (props: Record<string, unknown>) => { h.buttons.push(props); return null; }, buttonVariants: () => '' }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.send }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: h.success } }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { GeneralTab } from './general-tab';

const widget: WebWidgetDetail = {
  id: '33333333-3333-4333-8333-333333333333', name: 'Main site', public_key: 'wk_abcdefghijklmnopqrstuvwx', enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance: {}, display_rules: {}, prechat_form: {},
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const onDuplicated = vi.fn();
const clickDuplicate = () => {
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}><ConfirmProvider>
      <GeneralTab widget={widget} canEdit onSaved={() => {}} onDeleted={() => {}} onDuplicated={onDuplicated} embedOrigin="https://app.example.com" />
    </ConfirmProvider></NextIntlClientProvider>);
  (h.buttons.find((props) => props['data-testid'] === 'webchat-duplicate')!.onClick as () => void)();
};

beforeEach(() => { vi.clearAllMocks(); h.buttons.length = 0; });

it('hands over the copy', async () => {
  const copy = { ...widget, id: '55555555-5555-4555-8555-555555555555', name: 'Main site (2)', enabled: false };
  h.send.mockResolvedValue(json(201, { widget: copy }));
  clickDuplicate();
  await vi.waitFor(() => expect(onDuplicated).toHaveBeenCalledWith(copy));
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.error).not.toHaveBeenCalled();
});

it('shows the plan limit message and hands over nothing', async () => {
  h.send.mockResolvedValue(json(402, { error: 'plan_limit' }));
  clickDuplicate();
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith(en.Webchat.errors.plan_limit));
  expect(onDuplicated).not.toHaveBeenCalled();
});

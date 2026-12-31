// What the campaigns list says when the server refuses Resume because a cost cap still has no room.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async () => Response.json({ error: 'server text', code: 'cost_cap', hit: 'month' }, { status: 409 }),
}));

import { useBroadcastActions } from './broadcast-actions';

it.each(['bn', 'en', 'es', 'gu', 'hi', 'kn', 'ko', 'ml', 'mr', 'pa', 'pt', 'ta', 'te'])('says it in the language of the member (%s)', async (locale) => {
  const messages = (await import(`../../../messages/${locale}.json`)).default;
  const got: ReturnType<typeof useBroadcastActions>[] = [];
  const List = () => { got.push(useBroadcastActions({ onChanged: () => {} })); return null; };
  renderToStaticMarkup(<NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages}><List /></NextIntlClientProvider>);
  const actions = got[0];
  actions.run('resume', { id: 'b', name: 'Launch', status: 'paused', failed_count: 0, total_recipients: 1 } as Parameters<typeof actions.run>[1]);
  await vi.waitFor(() => expect(h.error).toHaveBeenLastCalledWith(messages.Campaigns.actions.errors.cost_cap));
});

import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const h = vi.hoisted(() => ({ enabled: [] as string[] }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: { enabled: h.enabled } }) }));

import { QuickActions } from './quick-actions';

const render = (...enabled: string[]) => {
  h.enabled = enabled;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><QuickActions /></NextIntlClientProvider>);
};
it('links to the Instagram home page only in a workspace that uses Instagram', () => {
  expect(render('whatsapp', 'instagram')).toContain('href="/instagram/home"');
  expect(render('instagram')).toContain('Instagram home');
  expect(render('whatsapp')).not.toContain('/instagram');
});
it('keeps the campaign shortcut for WhatsApp workspaces only', () => {
  expect(render('whatsapp', 'instagram')).toContain('href="/broadcasts/new"');
  expect(render('instagram')).not.toContain('/broadcasts/new');
});

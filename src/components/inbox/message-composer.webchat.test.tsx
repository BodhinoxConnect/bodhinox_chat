// v1.2-w3: the composer on a website chat keeps only text, photos, PDFs, emoji, quick replies and the
// record tools, never shows a closed window, and WhatsApp keeps every tool.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ account: { id: 'acc' }, profile: { full_name: 'Asha' }, accountId: 'acc' }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('./ai-assist/ai-translate', () => ({ TranslationPanel: () => null, useAiTranslate: () => ({ available: false }) }));
vi.mock('./follow-up-bar', () => ({ useFollowUps: () => ({ list: null, dialogs: null, menuItems: null }) }));
// Menus and dialogs render in portals (closed here): draw menu content inline, dialogs not at all.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { DropdownMenu: Pass, DropdownMenuContent: Pass, DropdownMenuGroup: Pass, DropdownMenuItem: Pass, DropdownMenuLabel: Pass,
    DropdownMenuSeparator: () => <hr />, DropdownMenuTrigger: Pass };
});

import { MessageComposer } from './message-composer';

const noop = () => undefined;
const sent = async () => true;
const render = (props: Partial<React.ComponentProps<typeof MessageComposer>>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={noop} getMessageFallback={({ namespace, key }) => `[${namespace}.${key}]`}>
    <MessageComposer conversationId="c1" sessionExpired={false} onSend={sent} onSendMedia={sent} onSendInteractive={noop}
      onOpenTemplates={noop} onSendLocation={noop} {...props} />
  </NextIntlClientProvider>,
);
const WHATSAPP_ONLY = ['sendTemplate', 'interactiveMessage', 'sendForm', 'sendPaymentLink', 'sendProducts', 'sendStorefrontLink',
  'voiceNote', 'mediaLibrary', 'location', 'video'].map((key) => `[Inbox.composer.${key}]`);

describe('MessageComposer on a website chat (v1.2-w3)', () => {
  it('shows none of the WhatsApp-only tools, and accepts photos and PDFs only', () => {
    const html = render({ channel: 'webchat' });
    for (const label of WHATSAPP_ONLY) expect(html, label).not.toContain(label);
    for (const key of ['photo', 'document', 'quickReplies']) expect(html, key).toContain(`[Inbox.composer.${key}]`);
    expect(html).toContain('accept="image/png,image/jpeg,image/webp,image/gif"');
    expect(html).toContain('accept="application/pdf"');
  });

  it('stays open when the 24-hour window would be closed on WhatsApp', () => {
    const textarea = (html: string) => html.match(/<textarea[^>]*>/)?.[0] ?? '';
    expect(textarea(render({ channel: 'webchat', sessionExpired: true }))).not.toMatch(/ disabled/);
    expect(textarea(render({ channel: 'whatsapp', sessionExpired: true }))).not.toBe(textarea(render({ channel: 'whatsapp' })));
  });

  it('keeps every tool on WhatsApp', () => {
    const html = render({ channel: 'whatsapp' });
    for (const label of WHATSAPP_ONLY) expect(html, label).toContain(label);
  });
});

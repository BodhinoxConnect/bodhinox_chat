// v1.2-w3: the "All website chats" box exists only while the server reports website chat (switch on).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ data: null as unknown }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.data }) }));
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Dialog: Pass, DialogContent: Pass, DialogDescription: Pass, DialogFooter: Pass, DialogHeader: Pass, DialogTitle: Pass };
});

import { MemberChannelsDialog, type MemberChannelList } from './member-channels-dialog';

const render = (channels: MemberChannelList) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => undefined} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <MemberChannelsDialog open onOpenChange={() => undefined} member={{ user_id: 'u1', name: 'Asha', channels }} numbers={[]} accounts={[]}
      onSaved={() => undefined} />
  </NextIntlClientProvider>,
);
const enabled = { enabled: ['whatsapp'] };

describe('MemberChannelsDialog website chat box', () => {
  beforeEach(() => { h.data = enabled; });

  it('switch off (no webchat in the channel state): no box, and an empty list still warns', () => {
    const html = render({ whatsapp: [], instagram: [] });
    expect(html).not.toContain('data-member-webchat');
    expect(html).not.toContain('channels.webchat');
    expect(html).toContain('channels.noneWarning');
    h.data = null;
    expect(render({ whatsapp: [], instagram: [] })).not.toContain('data-member-webchat');
  });

  it('switch on: the box shows the stored tick, and a tick alone is a valid list', () => {
    h.data = { ...enabled, webchat: { inUse: true } };
    expect(render({ whatsapp: [], instagram: [], webchat: false })).toContain('channels.noneWarning');
    const ticked = render({ whatsapp: [], instagram: [], webchat: true });
    expect(ticked).toContain('data-member-webchat');
    expect(ticked).not.toContain('channels.noneWarning');
  });
});

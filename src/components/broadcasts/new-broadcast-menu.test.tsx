import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type ItemProps = { onClick?: () => void; disabled?: boolean; render?: React.ReactElement<{ href?: string }>; children?: React.ReactNode };
const h = vi.hoisted(() => ({ items: [] as ItemProps[] }));
// The menu renders inline so its content (closed in a real browser) can be read, and each item's props are kept.
vi.mock('@/components/ui/dropdown-menu', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    DropdownMenu: pass,
    DropdownMenuContent: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuSeparator: () => null,
    DropdownMenuItem: (props: ItemProps) => {
      h.items.push(props);
      return <div>{props.children}</div>;
    },
  };
});

import type { WhatsAppNumberDto } from '@/components/settings/numbers/use-whatsapp-numbers';
import { NewBroadcastMenu } from './new-broadcast-menu';

const render = (canApi: boolean, onApi = vi.fn(), numbers: Partial<WhatsAppNumberDto>[] = []) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <NewBroadcastMenu canApi={canApi} onApi={onApi} numbers={numbers as WhatsAppNumberDto[]} />
  </NextIntlClientProvider>,
);

beforeEach(() => { h.items = []; vi.unstubAllEnvs(); });

describe('NewBroadcastMenu', () => {
  it('offers the wizard, the wizard on CSV upload, and an API campaign', () => {
    const html = render(true);
    expect(html).toContain('Broadcasts.page.newBroadcast');
    expect(html).toContain('Broadcasts.page.launch.broadcast');
    expect(html).toContain('Broadcasts.page.launch.csv');
    expect(html).toContain('Broadcasts.page.launch.api');
    expect(h.items.map((i) => i.render?.props.href ?? null)).toEqual(['/broadcasts/new', '/broadcasts/new?audience=csv', null]);
  });

  it('offers an SMS campaign only while its switch is on', () => {
    vi.stubEnv('NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED', 'true');
    expect(render(true)).toContain('Broadcasts.page.launch.sms');
    expect(h.items.map((i) => i.render?.props.href ?? null)).toEqual(['/broadcasts/new', '/broadcasts/new?audience=csv', '/broadcasts/new/sms', null]);
  });

  it('opens the API campaign dialog when the plan allows it', () => {
    const onApi = vi.fn();
    render(true, onApi);
    const api = h.items[2];
    expect(api.disabled).toBe(false);
    api.onClick?.();
    expect(onApi).toHaveBeenCalledOnce();
  });

  it('disables the API campaign when the plan does not include it', () => {
    render(false);
    expect(h.items[2].disabled).toBe(true);
    // The wizard choices stay available.
    expect(h.items[0].disabled).toBeUndefined();
    expect(h.items[1].disabled).toBeUndefined();
  });

  it('offers the chat link and QR code only with a connected number this person may use', () => {
    const title = 'whatsappNumbers.link.title';
    expect(render(true)).not.toContain(title);
    expect(render(true, vi.fn(), [{ id: 'a', removed: true }, { id: 'b', removed: false, accessible: false }])).not.toContain(title);
    expect(render(true, vi.fn(), [{ id: 'c', removed: false, accessible: true, display_phone_number: '12025550143' }])).toContain(title);
  });
});

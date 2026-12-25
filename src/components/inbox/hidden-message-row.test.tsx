// The collapsed placeholder of a message hidden from the team (v2.4-j).
import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import { HiddenMessageRow } from './hidden-message-row';

const AT = '2027-03-03T10:00:00Z';
const render = (props: Partial<React.ComponentProps<typeof HiddenMessageRow>> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <HiddenMessageRow hiddenByName="Asha" hiddenAt={AT} revealed={false} onToggle={() => {}} {...props} />
  </NextIntlClientProvider>);

/** Every button in a rendered element tree (function components are called, so the handlers are the real ones). */
function buttons(node: ReactNode): ReactElement<{ onClick?: () => void; children?: ReactNode }>[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(buttons);
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (el.type === 'button') return [el as ReactElement<{ onClick?: () => void; children?: ReactNode }>];
  return buttons(el.props?.children);
}

vi.mock('next-intl', async (original) => ({
  ...(await original<typeof import('next-intl')>()),
  useTranslations: () => (key: string, values?: Record<string, string>) => (values?.name ? `${key}:${values.name}` : key),
}));
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => 'when' }) }));

describe('HiddenMessageRow', () => {
  it('names who hid it and offers Show, and Unhide only with a handler', () => {
    const html = render();
    expect(html).toContain('hiddenBy:Asha');
    expect(html).toContain('show');
    expect(html).not.toContain('unhide');
    expect(render({ onUnhide: () => {} })).toContain('unhide');
    expect(render({ revealed: true })).toContain('collapse');
  });

  it('toggles with Show and unhides with Unhide', () => {
    const onToggle = vi.fn();
    const onUnhide = vi.fn();
    const [toggle, unhide] = buttons(HiddenMessageRow({ hiddenByName: 'Asha', hiddenAt: AT, revealed: false, onToggle, onUnhide }));
    toggle.props.onClick?.();
    expect(onToggle).toHaveBeenCalledOnce();
    unhide.props.onClick?.();
    expect(onUnhide).toHaveBeenCalledOnce();
  });
});

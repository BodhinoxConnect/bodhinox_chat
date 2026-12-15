import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import { CallingRowView, NumberCallingRow, type CallingView } from './number-calling-row';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);
const view = (extra: Partial<CallingView> = {}): CallingView => ({
  enabled: false, state: 'idle', meta_status: null, eligible: true, reason: null, last_error_code: null, last_synced_at: null, ...extra,
});
const noop = () => {};
const switchDisabled = (html: string) => {
  const tag = html.match(/<[^>]*role="switch"[^>]*>/)?.[0];
  expect(tag).toBeTruthy();
  return /\b(disabled=""|aria-disabled="true"|data-disabled="")/.test(tag!);
};

describe('NumberCallingRow', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('renders nothing while the public switch is off', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    expect(render(<NumberCallingRow number={{ id: 'n1', status: 'connected', removed: false }} canEdit />)).toBe('');
  });

  it('renders nothing for a removed or disconnected number', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(render(<NumberCallingRow number={{ id: 'n1', status: 'connected', removed: true }} canEdit />)).toBe('');
    expect(render(<NumberCallingRow number={{ id: 'n1', status: 'disconnected', removed: false }} canEdit />)).toBe('');
  });
});

describe('CallingRowView', () => {
  it('lets an editor switch an eligible number', () => {
    const html = render(<CallingRowView view={view()} canEdit busy={false} onToggle={noop} onCheck={noop} />);
    expect(html).toContain('WhatsApp calls');
    expect(html).toContain('Off');
    expect(switchDisabled(html)).toBe(false);
    expect(html).not.toContain('>Check<');
  });

  it('disables the switch for a non-editor', () => {
    expect(switchDisabled(render(<CallingRowView view={view({ enabled: true })} canEdit={false} busy={false} onToggle={noop} onCheck={noop} />))).toBe(true);
  });

  it('disables the switch for a coexistence number and says why', () => {
    const html = render(<CallingRowView view={view({ eligible: false, reason: 'coexistence' })} canEdit busy={false} onToggle={noop} onCheck={noop} />);
    expect(switchDisabled(html)).toBe(true);
    expect(html).toContain('WhatsApp Business app');
  });

  it('shows Check when the last change is not confirmed or failed', () => {
    const uncertain = render(<CallingRowView view={view({ state: 'uncertain' })} canEdit busy={false} onToggle={noop} onCheck={noop} />);
    expect(uncertain).toContain('Not confirmed');
    expect(uncertain).toContain('>Check<');
    expect(render(<CallingRowView view={view({ state: 'failed' })} canEdit busy={false} onToggle={noop} onCheck={noop} />)).toContain('>Check<');
    expect(render(<CallingRowView view={view({ state: 'uncertain' })} canEdit={false} busy={false} onToggle={noop} onCheck={noop} />)).not.toContain('>Check<');
  });
});

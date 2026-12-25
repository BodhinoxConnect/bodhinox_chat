// Saving an edit of an approved template: asked about only with the TTL build switch on; off, the PATCH goes out at once.
// No DOM in this suite: the dialog is rendered to markup with plain stand-ins, and the handlers it was given are called.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: { method: string }) => Promise<Response>>(),
  buttons: [] as { children?: unknown; onClick?: () => void }[],
  confirms: [] as { title: string; onConfirm: () => Promise<void> }[],
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/components/flows/forms/use-pickers', () => ({ usePublishedForms: () => [], stillLoading: () => false, loadFailed: () => false }));
vi.mock('@/components/ui/dialog', () => {
  const Plain = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: Plain, DialogContent: Plain, DialogDescription: Plain, DialogFooter: Plain, DialogHeader: Plain, DialogTitle: Plain };
});
vi.mock('@/components/ui/button', () => ({ Button: (props: Props) => { h.buttons.push(props); return <button>{props.children}</button>; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: (props: (typeof h.confirms)[number]) => { h.confirms.push(props); return null; } }));

import { TemplateEditorDialog } from './template-editor-dialog';
import { emptyTemplateForm } from './template-manager-helpers';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const text = messages.Settings.templates;
const LABEL = text.ttl.label as string;

function open(status: 'APPROVED' | 'REJECTED' = 'APPROVED') {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata">
      <TemplateEditorDialog open onOpenChange={() => undefined} editingId="tpl-1" draftId={null} editingStatus={status} onRefresh={async () => []}
        initial={{ ...emptyTemplateForm(), name: 'order_ready', category: 'Utility', body_text: 'Ready', ttl_seconds: 300 }} />
    </NextIntlClientProvider>);
  return { html, save: () => h.buttons.find((b) => b.children === text.saveResubmit)!.onClick!() };
}

beforeEach(() => {
  h.buttons.length = 0;
  h.confirms.length = 0;
  h.fetch.mockReset().mockImplementation(async () => Response.json({ success: true }));
});
afterEach(() => vi.unstubAllEnvs());

describe('editing an approved template', () => {
  it('saves at once and shows no time limit with the switch off', () => {
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', '');
    const { html, save } = open();
    expect(html).not.toContain(LABEL);
    save();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch.mock.calls[0]).toEqual(['/api/whatsapp/templates/tpl-1', expect.objectContaining({ method: 'PATCH' })]);
  });

  it('asks first with the switch on, and saves only once confirmed', async () => {
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', 'true');
    const { html, save } = open();
    expect(html).toContain(LABEL);
    save();
    expect(h.fetch).not.toHaveBeenCalled();
    await h.confirms.find((c) => c.title === text.editApproved.title)!.onConfirm();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('never asks for a template that is not approved', () => {
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', 'true');
    open('REJECTED').save();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});

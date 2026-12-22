// The AI help in the template editor (v3.1-e): what shows with the tools on and off, and the question before Submit.
// No DOM in this suite: the dialog is rendered to markup with plain stand-ins, and the handlers it was given are called.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({
  on: true,
  fetch: vi.fn<(url: string, init: { method: string }) => Promise<Response>>(),
  buttons: [] as { children?: unknown; onClick?: () => void }[],
  confirms: [] as { title: string; body?: unknown; destructive?: boolean; onConfirm: () => Promise<void> }[],
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/components/flows/forms/use-pickers', () => ({ usePublishedForms: () => [] }));
vi.mock('./template-ai-tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./template-ai-tools')>()), useTemplateAiTools: () => h.on,
}));
vi.mock('@/components/ui/dialog', () => {
  const Plain = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: Plain, DialogContent: Plain, DialogDescription: Plain, DialogFooter: Plain, DialogHeader: Plain, DialogTitle: Plain };
});
vi.mock('@/components/ui/button', () => ({ Button: (props: Props) => { h.buttons.push(props); return <button>{props.children}</button>; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: (props: (typeof h.confirms)[number]) => { h.confirms.push(props); return null; } }));

import { TemplateEditorDialog } from './template-editor-dialog';
import { TemplateStructureList } from './template-ai-tools';
import { emptyTemplateForm, type TemplateFormData } from './template-manager-helpers';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const text = messages.Settings.templates;
const inEnglish = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);

function open(form: Partial<TemplateFormData>) {
  const html = inEnglish(
    <TemplateEditorDialog open onOpenChange={() => undefined} editingId={null} draftId={null} onRefresh={async () => []}
      initial={{ ...emptyTemplateForm(), name: 'order_ready', category: 'Utility', ...form }} />);
  return {
    html,
    submit: () => h.buttons.find((b) => b.children === text.submitApproval)!.onClick!(),
    question: () => h.confirms.find((c) => c.title === text.aiTools.confirm.title),
  };
}
const BAD = { body_text: '{{1}}, your order is ready', body_samples: [''] };

beforeEach(() => {
  h.on = true;
  h.buttons.length = 0;
  h.confirms.length = 0;
  h.fetch.mockReset().mockImplementation(async () => Response.json({ success: true }));
});

describe('AI help in the template editor', () => {
  it('off: no buttons, no list, and Submit goes out at once', () => {
    h.on = false;
    const { html, submit, question } = open(BAD);
    for (const word of [text.aiTools.rewriteHint, text.aiTools.suggestCategory, text.aiTools.structureTitle]) expect(html).not.toContain(word);
    expect(question()).toBeUndefined();
    submit();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('on: shows the tools and the problems, and submits only once confirmed', async () => {
    const { html, submit, question } = open(BAD);
    for (const word of [text.aiTools.suggestCategory, text.aiTools.structureTitle, text.aiTools.issues.variable_at_start, 'Add a sample value for {{1}}.']) {
      expect(html).toContain(word);
    }
    submit();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(question()!.destructive).toBe(true);
    await question()!.onConfirm();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch.mock.calls[0]).toEqual(['/api/whatsapp/templates/submit', expect.objectContaining({ method: 'POST' })]);
  });

  it('on: a clean template is submitted without a question', () => {
    const { html, submit } = open({ body_text: 'Your order is ready' });
    expect(html).not.toContain(text.aiTools.structureTitle);
    submit();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('offers no rewrite for authentication or carousel templates', () => {
    for (const template_kind of ['authentication', 'carousel'] as const) {
      const { html } = open({ template_kind, body_text: 'New this week' });
      expect(html).not.toContain(text.aiTools.rewriteHint);
      expect(html).not.toContain(text.aiTools.suggestCategory);
    }
  });

  it('names the card and the header', () => {
    const html = inEnglish(<TemplateStructureList issues={[
      { code: 'variable_at_end', severity: 'error', where: { card: 2 } },
      { code: 'missing_sample', severity: 'error', where: 'header', n: 1 },
      { code: 'variables_not_in_order', severity: 'error', where: 'body' },
      { code: 'too_many_variables', severity: 'warning', where: 'body' },
    ]} />);
    expect(html).toContain(`Card 2: ${text.aiTools.issues.variable_at_end}`);
    expect(html).toContain('Add a sample value for {{1}} in the header.');
    expect(html).toContain('in order from {{1}}');
    expect(html).toContain(text.aiTools.issues.too_many_variables);
  });
});

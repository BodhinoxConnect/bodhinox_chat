// ie-h: the exact answer part of the Q&A form and of the source details.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/sheet', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: pass, SheetContent: pass, SheetFooter: pass, SheetHeader: pass, SheetTitle: pass };
});
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass };
});

import en from '../../../../messages/en.json';
import { SourceDetailDialog, SourceDialog } from './source-dialogs';
import { qaBody, type KnowledgeSourceView } from './source-view';

const { add, detail } = en.AiStudio.knowledge;
const source = (over: Partial<KnowledgeSourceView> = {}): KnowledgeSourceView => ({
  id: 's1', kind: 'text', qa: true, exact_answer: true, alt_questions: ['When do you open'], url: null, title: 'Timings?', status: 'ready',
  page_limit: 1, pages_indexed: 1, last_crawled_at: null, error: null, min_role: 'agent', customer_facing: true, created_at: '', updated_at: '', ...over,
});
const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const form = (s: KnowledgeSourceView, exactAvailable = true, answer = '9 to 5') => html(
  <SourceDialog state={{ kind: 'edit', source: s, question: 'Timings?', answer }} exactAvailable={exactAvailable} onClose={() => {}} onSaved={() => {}} />);
const details = (s: KnowledgeSourceView, exactAvailable = true) => html(
  <SourceDetailDialog source={s} canEdit exactAvailable={exactAvailable} onClose={() => {}} onEdit={() => {}} />);

it('shows the switch only when the server offers it, and the wordings only for an exact answer', () => {
  expect(form(source(), false)).not.toContain(add.exactLabel);
  expect(form(source())).toContain(add.exactLabel);
  expect(form(source())).toContain('value="When do you open"');
  expect(form(source({ exact_answer: false }))).not.toContain(add.altLabel);
});

it('stops adding wordings at five', () => {
  const button = (n: number) => form(source({ alt_questions: Array.from({ length: n }, (_, i) => `w${i}`) })).split('<button').find((b) => b.includes(add.altAdd));
  expect(button(4)).not.toContain('disabled=""');
  expect(button(5)).toContain('disabled=""');
});

it('says when the answer is too long for Instagram', () => {
  expect(form(source())).not.toContain(add.exactInstagramHint);
  expect(form(source(), true, 'क'.repeat(334))).toContain(add.exactInstagramHint);
  expect(form(source({ exact_answer: false }), true, 'क'.repeat(334))).not.toContain(add.exactInstagramHint);
});

it('promises word for word only for a source that answers customers', () => {
  expect(details(source())).toContain(detail.exactNote);
  const hidden = details(source({ customer_facing: false }));
  expect(hidden).not.toContain(detail.exactNote);
  expect(hidden).toContain(detail.exactUnused);
  expect(details(source(), false)).not.toContain(detail.altTitle);
});

it('sends the two keys only when offered, without blank wordings', () => {
  const fields = { question: ' Q ', answer: ' A ', exact: true, alts: [' one ', ' '] };
  expect(qaBody(fields, true)).toEqual({ question: 'Q', answer: 'A', exact: true, alt_questions: ['one'] });
  expect(qaBody({ ...fields, exact: false }, true)).toEqual({ question: 'Q', answer: 'A', exact: false, alt_questions: [] });
  expect(qaBody(fields, false)).toEqual({ question: 'Q', answer: 'A' });
});

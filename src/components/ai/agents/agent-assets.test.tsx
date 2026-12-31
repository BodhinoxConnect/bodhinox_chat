// v1.5-d: "Buttons and ready-made messages" in the agent editor and its list of allowed messages.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise<Response>(() => {})) }));
vi.mock('@/components/ai/channels/where-ai-answers', () => ({ WhereAiAnswers: () => null }));
vi.mock('@/components/ui/sheet', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: pass, SheetContent: pass, SheetDescription: pass, SheetFooter: pass, SheetHeader: pass, SheetTitle: pass };
});

import en from '../../../../messages/en.json';
import type { AgentAssetList, AgentAssetView } from '@/lib/ai/agent-assets';
import { deleteOutcomeKey, webFormsNote } from '@/components/inbox/media-library/media-picker';
import { AgentAssetsList } from './agent-assets';
import { AgentDialog } from './agent-dialog';
import type { AgentView } from './agent-view';

const { legend, saveFirst } = en.AiStudio.editor.richReplies;
const text = en.AiStudio.assets;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const agent = (over: Partial<AgentView> = {}): AgentView => ({
  id: 'a1', name: 'Shop', role: 'sales', instructions: 'Help', tone: null, channels: ['whatsapp'], hours: { mode: 'always', from: null, to: null },
  handoff_rules: { keywords: [], on_low_confidence: true, confidence_threshold: 0, max_turns_before_handoff: 6 }, rich_replies: true,
  enabled: true, is_default: false, position: 0, stats: null, ...over,
});
const dialog = (a: AgentView | null, on?: boolean) => render(
  <AgentDialog open agent={a} takenNames={[]} richRepliesAvailable={on} onOpenChange={() => {}} onSaved={() => {}} />);

it('shows the section only when the deployment offers it, and the list only for a saved agent', () => {
  expect(dialog(agent())).not.toContain(legend);
  expect(dialog(agent(), true)).toContain(legend);
  expect(dialog(agent(), true)).not.toContain(saveFirst);
  expect(dialog(agent({ synthetic: true }), true)).toContain(saveFirst);
  expect(dialog(null, true)).toContain(legend);
  expect(dialog(null, true)).not.toContain(saveFirst); // off for a new agent
});

const asset = (over: Partial<AgentAssetView> = {}): AgentAssetView => ({
  id: 'x1', kind: 'template', ref_id: 'r1', name: 'spring (en)', category: 'Marketing', preview: 'Spring is here', when_to_use: 'asks for offers', problem: null, ...over,
});
const list = (over: Partial<AgentAssetList> = {}) => render(<AgentAssetsList view={{ assets: [asset()], max: 10, available: [], ...over }} onChange={() => {}} />);

it('names each message, when to use it, why one is not sent, and what a template costs', () => {
  const html = list({ assets: [asset(), asset({ id: 'x2', ref_id: 'r2', name: 'old', problem: 'not_approved' })] });
  expect(html).toContain('Template · Marketing');
  expect(html).toContain('value="asks for offers"');
  expect(html).toContain('aria-label="Remove spring (en)"');
  expect(html.split(text.problems.not_approved)).toHaveLength(2);
  expect(html).toContain(text.costNote);
});
it('offers what is not listed yet, and says when the list is full', () => {
  const option = { kind: 'template' as const, ref_id: 'r1', name: 'spring (en)', category: null, preview: '' };
  expect(list({ assets: [], available: [option] })).toContain(text.empty);
  expect(list({ assets: [], available: [option] })).toContain(`aria-label="${text.add}"`);
  expect(list({ available: [option] })).not.toContain(`aria-label="${text.add}"`);
  expect(list({ max: 1, available: [{ ...option, ref_id: 'r9' }] })).toContain('up to 1 messages');
});
it('offers the media library only while files may be sent, and shows a file with its kind and problem', () => {
  expect(list()).not.toContain(text.addFile);
  expect(list()).not.toContain(text.fileHint);
  const html = list({ files_available: true, assets: [
    asset({ kind: 'document', name: 'brochure.pdf', category: null, preview: '' }),
    asset({ id: 'x2', ref_id: 'r2', kind: 'media', name: 'shop.jpg', category: null, preview: '', problem: 'file_missing' }),
  ] });
  for (const part of [text.addFile, text.fileHint, text.photosHint, text.document, text.picture, text.problems.file_missing]) expect(html).toContain(part);
  expect(list({ files_available: true, max: 1 })).not.toContain(text.addFile);
});
it('says when an AI agent still sends a file that left the library', () => {
  expect(deleteOutcomeKey({ outcome: 'hidden', references: ['message', 'ai_agent'] })).toBe('hiddenByAgent');
  // The web forms that offered it, beside either answer; without names for who may not open them.
  expect([webFormsNote({}), webFormsNote({ web_forms: [] }), webFormsNote({ web_forms: ['Signup', 'Guide'] })])
    .toEqual([null, { key: 'webFormStopped', names: '' }, { key: 'webFormsStopped', names: 'Signup, Guide' }]);
  expect(deleteOutcomeKey({ outcome: 'hidden', references: ['message'] })).toBe('hidden');
  expect(deleteOutcomeKey({ outcome: 'deleted' })).toBe('deleted');
});

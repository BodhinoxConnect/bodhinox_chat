// v1.5-b: the "Answer voice notes" row of the agent editor.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ai/channels/where-ai-answers', () => ({ WhereAiAnswers: () => null }));
vi.mock('@/components/ui/sheet', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: pass, SheetContent: pass, SheetDescription: pass, SheetFooter: pass, SheetHeader: pass, SheetTitle: pass };
});

import en from '../../../../messages/en.json';
import { AgentDialog } from './agent-dialog';
import type { VoiceNotes } from './agent-view';

const { label, transcriptsOff } = en.AiStudio.editor.voiceNotes;
const render = (voiceNotes?: VoiceNotes | null) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <AgentDialog open agent={null} takenNames={[]} voiceNotes={voiceNotes} onOpenChange={() => {}} onSaved={() => {}} />
  </NextIntlClientProvider>);

it('shows the row only when the deployment offers it, and says when voice notes are not written out', () => {
  expect(render()).not.toContain(label);
  expect(render(null)).toBe(render());
  expect(render('ready')).toContain(label);
  expect(render('ready')).not.toContain(transcriptsOff);
  expect(render('transcripts_off')).toContain(transcriptsOff);
});

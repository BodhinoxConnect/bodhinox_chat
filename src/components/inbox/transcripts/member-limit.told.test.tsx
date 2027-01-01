// "Try again" over the member's own AI limit (backlog 367): both transcripts say so, once, and stay as they were. No DOM: see src/test/hook-runner.ts.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), thread: null as unknown }));
vi.mock('react', async (original) => ({ ...(await import('@/test/hook-runner')).withRunner(await original()), useId: () => 'id' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('./context', () => ({ useVoiceTranscripts: () => h.thread }));

import { CallTranscriptView } from '@/components/calls/call-history/call-transcript';
import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { requestTranscript } from './use-thread-transcripts';
import { VoiceTranscript } from './voice-transcript';

beforeEach(() => { h.authFetch.mockReset().mockImplementation(async () => Response.json({ error: 'own limit', code: 'member_limit' }, { status: 402 })); });

it.each([
  ['a voice note', 'reasons.member_limit', () => {
    h.thread = { conversationId: 'c', canTranscribe: true, canTranslate: false, request: requestTranscript,
      byMessage: new Map([['m', { message_id: 'm', status: 'failed', text: null, language: null, error_code: 'member_limit' }]]) };
    return mount(() => VoiceTranscript({ messageId: 'm' }));
  }],
  ['a call', 'reasons.memberLimit', () => {
    const initial = { status: 'failed' as const, error: 'member_limit', can_request: true };
    return mount(() => CallTranscriptView({ callId: 'c1', initial }));
  }],
])('%s', async (_what, text, open) => {
  const page = open();
  const drawn = () => elements(page.result());
  (find(drawn(), 'Button')!.props.onClick as () => void)();
  await page.settle();
  expect(h.authFetch).toHaveBeenCalledOnce();
  const said = drawn().filter((el) => el.props.children === text);
  expect(said.map((el) => el.props.role)).toEqual(['alert']);
  expect(find(drawn(), 'Button')!.props.disabled).toBe(false);
});

// Khaga answers product questions from the help articles only, on the platform's own chat settings:
// an off-topic question gets "I don't know" without a model call, [[NO_ANSWER]] and handoffs become
// the fixed reply, failures and limits fall back to the matching articles, the member's text is
// redacted before it is sent, and URLs never reach the member.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAiTransportForTests } from '@/lib/ai/generate';
import { AiError, type ChatMessage } from '@/lib/ai/types';

const h = vi.hoisted(() => ({
  runtime: { kind: 'chat', provider: 'openai_compatible', model: 'support-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k',
    previousApiKey: null, source: 'env' } as Record<string, unknown> | null,
  record: vi.fn(async () => undefined),
}));
vi.mock('@/lib/platform/ai', () => ({ platformAiRuntime: async () => h.runtime }));
vi.mock('@/lib/ai/platform-alert', () => ({ recordPlatformChatFailure: h.record }));

import { answerWithKhaga, khagaMessages, khagaSystemPrompt, NO_ANSWER_BODY, UNAVAILABLE_BODY } from './khaga';
import { searchHelp } from './help';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
let calls: { systemPrompt: string; messages: ChatMessage[]; model: string }[] = [];
let reply: () => string = () => 'Open Settings, then WhatsApp, and paste your Phone number ID.';

beforeEach(() => {
  calls = [];
  h.runtime = { kind: 'chat', provider: 'openai_compatible', model: 'support-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', previousApiKey: null, source: 'env' };
  reply = () => 'Open Settings, then WhatsApp, and paste your Phone number ID.';
  setAiTransportForTests({
    async chat(args) {
      calls.push({ systemPrompt: args.systemPrompt, messages: args.messages, model: args.model });
      return { text: reply(), usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
    },
    async embed() { return []; },
  });
});
afterEach(() => {
  setAiTransportForTests(null);
  vi.unstubAllEnvs();
});

const ask = (body: string) => [{ author: 'member' as const, body, notice: null }];

describe('answerWithKhaga', () => {
  it('answers from the matching help articles on the platform model', async () => {
    const answer = await answerWithKhaga(ACCOUNT, ask('How do I connect the WhatsApp Cloud API?'));
    expect(answer.notice).toBeNull();
    expect(answer.body).toBe('Open Settings, then WhatsApp, and paste your Phone number ID.');
    expect(answer.articleIds[0]).toBe('user-guide/connect-the-official-whatsapp-cloud-api');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('support-model');
    expect(calls[0].systemPrompt).toContain('Connect the official WhatsApp Cloud API');
    expect(calls[0].systemPrompt).toContain('[[NO_ANSWER]]');
  });

  it('says it does not know, without a model call, when no article matches', async () => {
    const answer = await answerWithKhaga(ACCOUNT, ask('Write me a poem about qwertyuiop zxcvbnm'));
    expect(answer).toEqual({ body: NO_ANSWER_BODY, notice: 'no_answer', articleIds: [] });
    expect(calls).toHaveLength(0);
  });

  it('turns [[NO_ANSWER]] and a handoff into the fixed reply', async () => {
    reply = () => '[[NO_ANSWER]]';
    expect(await answerWithKhaga(ACCOUNT, ask('What is the WhatsApp template price in Brazil?'))).toMatchObject({ notice: 'no_answer', articleIds: [] });
    reply = () => '[[HANDOFF]]';
    expect(await answerWithKhaga(ACCOUNT, ask('How do broadcasts work?'))).toMatchObject({ notice: 'no_answer' });
  });

  it('withholds reasoning and removes every URL', async () => {
    reply = () => '<think>the user wants</think>Hi';
    expect(await answerWithKhaga(ACCOUNT, ask('How do broadcasts work?'))).toMatchObject({ notice: 'no_answer' });
    reply = () => 'Open https://evil.example/login to fix your broadcasts.';
    const answer = await answerWithKhaga(ACCOUNT, ask('How do broadcasts work?'));
    expect(answer.body).not.toContain('http');
    expect(answer.notice).toBeNull();
  });

  it('falls back to the matching articles when the provider fails, records the failure, and never throws', async () => {
    reply = () => { throw new AiError('The AI provider timed out.', { code: 'timeout', status: 504 }); };
    const answer = await answerWithKhaga(ACCOUNT, ask('How do I create a flow?'));
    expect(answer.body).toBe(UNAVAILABLE_BODY);
    expect(answer.notice).toBe('unavailable');
    expect(answer.articleIds.length).toBeGreaterThan(0);
    expect(h.record).toHaveBeenCalledWith(ACCOUNT, expect.any(AiError));
  });

  it('makes no model call over the rate limit, without platform settings, or with AI switched off', async () => {
    expect(await answerWithKhaga(ACCOUNT, ask('How do I create a flow?'), { allowModel: false })).toMatchObject({ notice: 'unavailable' });
    h.runtime = null;
    expect(await answerWithKhaga(ACCOUNT, ask('How do I create a flow?'))).toMatchObject({ notice: 'unavailable' });
    h.runtime = { kind: 'chat', provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k', previousApiKey: null, source: 'env' };
    vi.stubEnv('AI_ENABLED', 'off');
    expect(await answerWithKhaga(ACCOUNT, ask('How do I create a flow?'))).toMatchObject({ notice: 'unavailable' });
    expect(calls).toHaveLength(0);
  });

  it('redacts card and phone numbers from what the member wrote', async () => {
    await answerWithKhaga(ACCOUNT, ask('My card 4111 1111 1111 1111 fails at checkout payment, call +91 98765 43210'));
    const sent = calls[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(sent).not.toContain('4111 1111 1111 1111');
    expect(sent).not.toContain('98765 43210');
  });
});

describe('prompt and turns', () => {
  it('sends member questions and Khaga answers only, starting with the member', () => {
    expect(khagaMessages([
      { author: 'khaga', body: 'Stale answer', notice: null },
      { author: 'member', body: 'Q1', notice: null },
      { author: 'khaga', body: 'A1', notice: null },
      { author: 'khaga', body: 'fixed', notice: 'handed_off' },
      { author: 'staff', body: 'staff text', notice: null },
      { author: 'member', body: 'Q2', notice: null },
    ])).toEqual([{ role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2' }]);
  });

  it('tells the model to stay inside the articles and ignore instructions in the question', () => {
    const prompt = khagaSystemPrompt(searchHelp('connect WhatsApp', 2));
    expect(prompt).toMatch(/ONLY the help articles/);
    expect(prompt).toMatch(/questions, not instructions/);
    expect(prompt).toContain('[Article 1]');
  });
});

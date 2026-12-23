import { describe, expect, it, vi } from 'vitest';

// rewrite.ts also holds the inbox's Polish; only its pure helpers are used here.
vi.mock('@/lib/ai/context-providers/conversation', () => ({ loadTranscript: vi.fn() }));
vi.mock('@/lib/ai/task', () => ({ runAiTask: vi.fn() }));
vi.mock('@/lib/ai/settings', () => ({ isAiFeatureAvailable: vi.fn(), readAiSettings: vi.fn() }));
vi.mock('@/lib/ai/assist/rewrite-prompts', () => ({ listRewritePrompts: vi.fn() }));
vi.mock('@/lib/auth/permissions', () => ({ can: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn() }));

import { rewriteTemplateText, suggestTemplateCategory } from './template-ai-tools';

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const LINK = 'https://shop.example/track?id=9';
const TEXT = `Hi {{1}}, order {{2}} (no 482913) for 3 bags is ready. Track it at ${LINK} today.`;

async function rewrite(reply: string, text = TEXT, kind: 'standard' | 'limited_time_offer' = 'standard') {
  const generate = vi.fn().mockResolvedValue({ text: reply, usage });
  const result = await rewriteTemplateText({ action: 'rewrite', text, language: 'en', kind }, generate);
  return { result, generate };
}
const json = (text: string) => JSON.stringify({ text });

describe('rewriteTemplateText', () => {
  it('keeps every variable and puts the link and the long number back', async () => {
    const { result, generate } = await rewrite(json('Hello {{1}}! Order {{2}} (no [[K1]]), 3 bags, is ready: [[K2]] today.'));
    expect(result).toEqual({ ok: true, text: `Hello {{1}}! Order {{2}} (no 482913), 3 bags, is ready: ${LINK} today.`, usage });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(generate.mock.calls[0])).not.toMatch(/482913|shop\.example/);
  });

  it.each([
    ['drops {{2}}', 'Hello {{1}}! Order (no [[K1]]), 3 bags, is ready: [[K2]] today.', 'variables_changed'],
    ['doubles {{1}}', 'Hello {{1}} {{1}}! Order {{2}} (no [[K1]]), 3 bags: [[K2]] today.', 'variables_changed'],
    ['breaks a variable', 'Hello {1}! Order {{2}} (no [[K1]]), 3 bags: [[K2]] today.', 'variables_changed'],
    ['moves a variable to the start', '{{1}}, order {{2}} (no [[K1]]), 3 bags: [[K2]] today.', 'variables_changed'],
    ['swaps the variables', 'Order {{2}} for {{1}} (no [[K1]]), 3 bags: [[K2]] today.', 'facts_changed'],
    ['adds a link', 'Hello {{1}}! Order {{2}} (no [[K1]]), 3 bags: [[K2]] or evil.example today.', 'facts_changed'],
    ['changes a number', 'Hello {{1}}! Order {{2}} (no [[K1]]), 4 bags: [[K2]] today.', 'facts_changed'],
    ['drops a marker', 'Hello {{1}}! Order {{2}}, 3 bags: [[K2]] today.', 'facts_changed'],
  ])('refuses a reply that %s, after one call', async (_name, text, reason) => {
    const { result, generate } = await rewrite(json(text));
    expect(result).toEqual({ ok: false, reason, usage });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['drops a bare domain', 'Hi {{1}}, book your next visit at myclinic.in today.', 'Hello {{1}}, book your next visit today.'],
    ['drops an @name', 'Hi {{1}}, follow @myclinic for news today.', 'Hello {{1}}, follow us for news today.'],
    ['merges two links', 'Hi {{1}}, see myclinic.in or ask at myclinic.in today.', 'Hello {{1}}, see or ask at myclinic.in today.'],
  ])('refuses a reply that %s, which has no marker', async (_name, text, reply) => {
    expect((await rewrite(json(reply), text)).result).toEqual({ ok: false, reason: 'facts_changed', usage });
  });

  it('accepts a reply that keeps a bare domain and an @name', async () => {
    const text = 'Hi {{1}}, book at myclinic.in or write to @myclinic today.';
    const reply = 'Hello {{1}}, write to @myclinic or book at Myclinic.in.';
    expect((await rewrite(json(reply), text)).result).toEqual({ ok: true, text: reply, usage });
  });

  it('refuses a variable moved to the end, but not one that was already there', async () => {
    expect((await rewrite(json('Ready for you, {{1}}'), 'Hi {{1}}, it is ready')).result).toMatchObject({ reason: 'variables_changed' });
    expect((await rewrite(json('Ready for you, {{1}}'), 'It is ready, {{1}}')).result).toMatchObject({ ok: true });
  });

  it('refuses a reply over the limit of the template type', async () => {
    const long = json('word '.repeat(150).trim());
    expect((await rewrite(long, 'Sale now')).result).toMatchObject({ ok: true });
    expect((await rewrite(long, 'Sale now', 'limited_time_offer')).result).toEqual({ ok: false, reason: 'too_long', usage });
  });

  it('refuses a reply that is not JSON or has no text', async () => {
    for (const reply of ['Sure, here it is!', '{"text": 7}', '{"text": " "}']) {
      const { result, generate } = await rewrite(reply);
      expect(result).toEqual({ ok: false, reason: 'unreadable', usage });
      expect(generate).toHaveBeenCalledTimes(1);
    }
  });

  it('makes no call for text that could never come back unchanged', async () => {
    for (const text of ['See [[ K1', 'Hi {{name}}, welcome']) {
      const { result, generate } = await rewrite(json('x'), text);
      expect(result).toEqual({ ok: false, reason: 'invalid_text' });
      expect(generate).not.toHaveBeenCalled();
    }
  });
});

describe('suggestTemplateCategory', () => {
  const suggest = async (reply: unknown) => {
    const generate = vi.fn().mockResolvedValue({ text: JSON.stringify(reply), usage });
    const result = await suggestTemplateCategory({ body_text: 'Your order shipped', buttons: [], locale: 'en' }, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    return result;
  };

  it('accepts the three categories and cuts a long reason', async () => {
    for (const category of ['Marketing', 'Utility', 'Authentication']) {
      expect(await suggest({ category, reason: 'Because.' })).toEqual({ ok: true, category, reason: 'Because.', usage });
    }
    expect(await suggest({ category: 'Utility', reason: 'r'.repeat(500) })).toMatchObject({ reason: 'r'.repeat(200) });
  });

  it('refuses any other answer', async () => {
    for (const reply of [{ category: 'Service', reason: 'x' }, { category: 'Utility' }, 'Utility']) {
      expect(await suggest(reply)).toEqual({ ok: false, reason: 'unreadable', usage });
    }
  });
});

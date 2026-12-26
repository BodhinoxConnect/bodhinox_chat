// ca3-b, without a database: the table of what each refusal allows, the texts, and the replies the voice service is tested with too.
// The limits, the task, the repeated request and the calls at once: fallback.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VOICE_LANGUAGES } from './config';
import { FALLBACK_RULES, FALLBACK_TEXT_MAX, fallbackReply, type FallbackFacts, type VoiceFallback } from './fallback';
import { VOICE_ERROR_CODES } from './internal-http';

const STAFF_PHONE = '919876543210';
const facts = (change: Partial<FallbackFacts> = {}): FallbackFacts => ({ workspace: 'Asha Sarees', language: 'en-IN', voice_name: null, forward_to: null, ...change });
const texts = (reply: VoiceFallback) => [reply.text, reply.failed_text ?? ''].join(' ');

describe('the table', () => {
  it('money, rent, plan and suspension never forward, and every code that is not listed gives nothing', () => {
    const of = (rule: string) => VOICE_ERROR_CODES.filter((code) => (FALLBACK_RULES as Record<string, string>)[code] === rule).sort();
    expect(of('forward')).toEqual(['line_off', 'line_paused', 'no_agent', 'platform_busy', 'voice_off', 'workspace_busy']);
    expect(of('message')).toEqual(['no_balance', 'plan_off', 'rent_due', 'spend_cap', 'workspace_suspended']);
    expect(Object.keys(FALLBACK_RULES)).toHaveLength(11);
  });
});

describe('the texts', () => {
  it.each(VOICE_LANGUAGES)('%s: name the business and 112, and a call back is promised only when staff have the number', (language) => {
    const known = fallbackReply('message', facts({ language }), true), hidden = fallbackReply('message', facts({ language }), false);
    for (const reply of [known, hidden]) {
      expect(reply).toEqual({ mode: 'message', language, voice: null, text: expect.stringContaining('Asha Sarees'), transfer_to: null, failed_text: null });
      expect(reply.text).toContain('112');
    }
    expect(known.text).not.toBe(hidden.text);
  });
  it.each(VOICE_LANGUAGES)('%s: a forward says one sentence, and its message for a failed transfer promises nothing, because no task was made', (language) => {
    const reply = fallbackReply('forward', facts({ language, forward_to: STAFF_PHONE, voice_name: 'ritu' }), true);
    expect(reply).toMatchObject({ mode: 'forward', language, voice: 'ritu', transfer_to: STAFF_PHONE, failed_text: fallbackReply('message', facts({ language }), false).text });
    expect(texts(reply)).not.toContain(STAFF_PHONE);
  });
  it.each(VOICE_LANGUAGES)('%s: any name of a workspace fits, and one without a letter is left out', (language) => {
    for (const letter of ['a', 'త', 'क', '\u{1F600}a'])
      for (const reply of [fallbackReply('message', facts({ language, workspace: letter.repeat(5_000) }), true), fallbackReply('forward', facts({ language, workspace: letter.repeat(5_000), forward_to: STAFF_PHONE }), true)])
        for (const text of [reply.text, reply.failed_text ?? '']) expect(text.length).toBeLessThanOrEqual(FALLBACK_TEXT_MAX + (letter.length > 1 ? 120 : 0));
    const unnamed = fallbackReply('message', facts({ language, workspace: null }), true).text;
    for (const workspace of ['', ' \n', '***']) expect(fallbackReply('message', facts({ language, workspace }), true).text).toBe(unnamed);
    expect(unnamed).not.toMatch(/null|undefined| {2}/);
  });
  it('none speaks of money', () => {
    for (const language of VOICE_LANGUAGES) for (const callBack of [true, false]) for (const forward_to of [null, STAFF_PHONE])
      expect(texts(fallbackReply(forward_to ? 'forward' : 'message', facts({ language, forward_to }), callBack)))
        .not.toMatch(/money|balance|pay|paid|rent|bill|limit|plan|suspend|recharge|₹|\brs\b|पैसे|बैलेंस|भुगतान|रिचार्ज|బ్యాలెన్స్|డబ్బు|చెల్లిం|రీఛార్జ్/i);
  });
  it('a language that was taken out is spoken in English', () => {
    for (const language of [null, 'ta-IN', 'fr-FR']) expect(fallbackReply('message', facts({ language }), true)).toEqual(fallbackReply('message', facts(), true));
  });
  it('a repeated forward whose number was taken back since becomes the message', () => {
    expect(fallbackReply('forward', facts(), true)).toEqual(fallbackReply('message', facts(), false));
  });
});

describe('the shared vectors', () => {
  type Case = { name: string; given: (FallbackFacts & { mode: 'message' | 'forward'; call_back: boolean }) | null; reply: { error: string; fallback?: Partial<VoiceFallback> | null }; service: string };
  const cases = (JSON.parse(readFileSync(join(process.cwd(), 'docs/voice-internal/test-vectors.json'), 'utf8')) as { inbound_fallback: Case[] }).inbound_fallback;
  /** "Usable" as the document defines it for the voice service. */
  const service = ({ fallback: f }: Case['reply']) => {
    const speakable = (text: unknown) => typeof text === 'string' && text.length >= 1 && [...text].length <= FALLBACK_TEXT_MAX;
    if (!f || !(VOICE_LANGUAGES as readonly unknown[]).includes(f.language) || !speakable(f.text)) return 'nothing';
    if (f.mode === 'message') return 'message';
    return f.mode === 'forward' && /^91[6-9][0-9]{9}$/.test(f.transfer_to ?? '') && speakable(f.failed_text) ? 'forward' : 'nothing';
  };
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(VOICE_ERROR_CODES).toContain(c.reply.error);
    expect(service(c.reply)).toBe(c.service);
    if (c.given) expect(fallbackReply(c.given.mode, c.given, c.given.call_back)).toEqual(c.reply.fallback);
  });
  it('hold replies the app makes for both ways', () => {
    expect(new Set(cases.filter((c) => c.given).map((c) => c.service))).toEqual(new Set(['message', 'forward']));
  });
});

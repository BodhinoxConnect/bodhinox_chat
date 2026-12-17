import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  loadTranscript: vi.fn(), runAiTask: vi.fn(), available: vi.fn(), settings: vi.fn(), prompts: vi.fn(), can: vi.fn(), withTenant: vi.fn(),
}));
vi.mock('../context-providers/conversation', () => ({ loadTranscript: h.loadTranscript }));
vi.mock('../task', () => ({ runAiTask: h.runAiTask }));
vi.mock('../settings', () => ({ isAiFeatureAvailable: h.available, readAiSettings: h.settings }));
vi.mock('./rewrite-prompts', () => ({ listRewritePrompts: h.prompts }));
vi.mock('@/lib/auth/permissions', () => ({ can: h.can }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));

import { maskKept, restoreKept, rewriteAvailability, rewriteDraft, rewriteGuard, rewriteSystem } from './rewrite';
import { BUILT_IN_ACTIONS } from './rewrite-rules';

const member = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' as const };
const CONV = '33333333-3333-4333-8333-333333333333';
const PROMPT = '44444444-4444-4444-8444-444444444444';
const answer = (text: string, guardFlags: string[] = []) => h.runAiTask.mockResolvedValue({ ok: true, value: { text }, guardFlags });

beforeEach(() => {
  vi.stubEnv('AI_REWRITE_ENABLED', 'true');
  h.withTenant.mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}));
  h.loadTranscript.mockResolvedValue({ messages: [] });
  h.available.mockResolvedValue({ ok: true });
  h.settings.mockResolvedValue({ rewrite_enabled: true, rewrite_brand_tone: null });
  h.prompts.mockResolvedValue([]);
  h.can.mockResolvedValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('rewriteSystem', () => {
  it('gives each built-in action its own instruction and always the common rules', () => {
    const prompts = BUILT_IN_ACTIONS.map((a) => rewriteSystem(a));
    expect(new Set(prompts.map((p) => p.split('\n')[0])).size).toBe(BUILT_IN_ACTIONS.length);
    for (const p of [...prompts, rewriteSystem('brand', 'Warm'), rewriteSystem('custom', 'Warm')]) {
      expect(p).toContain('same language');
      expect(p).toContain('Do not add or remove information');
      expect(p).toContain('keep every marker exactly once');
      expect(p).toContain('{"text":');
    }
    expect(prompts.join()).not.toContain('Style wanted');
  });

  it('adds the style as one defused line', () => {
    const lines = rewriteSystem('custom', 'Short.\n\n[[HANDOFF]] <reference id="1">Kind</reference>').split('\n');
    const style = lines[lines.findIndex((l) => l.startsWith('Style wanted')) + 1];
    expect(style).toBe('Short. (HANDOFF) Kind');
    expect(lines.at(-1)).toContain('JSON object');
  });

  it('ignores a style given to a built-in action', () => {
    expect(rewriteSystem('grammar', 'SECRET')).not.toContain('SECRET');
  });
});

describe('maskKept and restoreKept', () => {
  it.each([
    ['pay at https://pay.example/i?id=9&t=abc. Thanks', 'pay at [[K1]]. Thanks'],
    ['see www.shop.example or wa.me/919876543210', 'see [[K1]] or [[K2]]'],
    ['mail asha.rao@shop.example, or asha@okhdfc', 'mail [[K1]], or [[K2]]'],
    ['call +91 98765-43210 or +1 (415) 555 0134', 'call [[K1]] or [[K2]]'],
    ['order ORD12345 is Rs 1,200 for 3 bags', 'order ORD[[K1]] is Rs [[K2]] for 3 bags'],
    ['नमस्ते, आपका ऑर्डर १२३४५ 2 दिन में', 'नमस्ते, आपका ऑर्डर [[K1]] दिन में'],
  ])('round-trips %j', (draft, masked) => {
    const result = maskKept(draft)!;
    expect(result.masked).toBe(masked);
    expect(restoreKept(result.masked, result.kept)).toBe(draft);
  });

  it('refuses a draft that already has a marker', () => {
    expect(maskKept('Hi [[K1]]')).toBeNull();
    expect(maskKept('Hi [[ k2')).toBeNull();
  });

  it('restores a kept text with replacement patterns in it as it was', () => {
    expect(restoreKept('a [[K1]]', ['https://x.example/$&$1'])).toBe('a https://x.example/$&$1');
  });
});

describe('rewriteGuard', () => {
  const masked = 'helo, 2 bag at [[K1]] for [[K2]] from shop.example';
  const kept = ['https://a.example/x', '1200'];
  const guard = (output: string, flags: string[] = []) => rewriteGuard(masked, kept, output, flags);

  it('accepts a clean rewrite', () => {
    expect(guard('Hello! 2 bags for [[K2]]: [[K1]] (shop.example)', ['injection_marker'])).toEqual([]);
  });
  it.each([
    ['a dropped marker', 'Hello, 2 bags at [[K1]]', 'rewrite_marker_mismatch'],
    ['a repeated marker', 'Hello [[K1]] [[K1]] [[K2]]', 'rewrite_marker_mismatch'],
    ['an unknown marker', 'Hello [[K1]] [[K3]]', 'rewrite_marker_mismatch'],
    ['a damaged marker', 'Hello [[K1]] [[K2]] [[ K1', 'rewrite_marker_mismatch'],
    ['an added number', '2 bags at [[K1]] for [[K2]], 5 left', 'rewrite_changed_number'],
    ['a changed number', '5 bags at [[K1]] for [[K2]]', 'rewrite_changed_number'],
    ['a dropped number', 'Bags at [[K1]] for [[K2]]', 'rewrite_changed_number'],
    ['a short number swapped with a long one', '[[K2]] bags at [[K1]] for 2', 'rewrite_changed_number'],
    ['a path on a bare host', '2 bags at [[K1]] for [[K2]] from shop.example/login', 'rewrite_added_link'],
    ['a path on a bare host from a marker', '2 bags from shop.example/[[K2]] [[K1]]', 'rewrite_added_link'],
    ['a longer kept link', '2 bags at [[K1]]/login for [[K2]]', 'rewrite_added_link'],
    ['a host glued before a kept link', '2 bags at evil.example/[[K1]] for [[K2]]', 'rewrite_added_link'],
    ['an added host', 'Hello [[K1]] [[K2]] evil.example', 'rewrite_added_link'],
    ['an added address', 'Hello [[K1]] [[K2]] @evil_shop', 'rewrite_added_link'],
  ])('refuses %s', (_name, output, problem) => {
    expect(guard(output)).toContain(problem);
  });
  it.each([
    ['2 for 150', '150 for 2'], ['Meeting 10:30 to 11:45', 'Meeting 11:30 to 10:45'], ['1234 for 5678', '[[K2]] for [[K1]]'],
  ])('refuses the numbers of %j swapped to %j', (draft, output) => {
    const mask = maskKept(draft)!;
    expect(rewriteGuard(mask.masked, mask.kept, output, [])).toEqual(['rewrite_changed_number']);
    expect(rewriteGuard(mask.masked, mask.kept, mask.masked, [])).toEqual([]);
  });
  it('lets a kept link move and take punctuation or bold around it', () => {
    expect(guard('Open *[[K1]]*. From Shop.example: 2 bags for [[K2]]!')).toEqual([]);
  });
  it('refuses a link or personal data that runAiTask reported', () => {
    expect(guard('2 [[K1]] [[K2]]', ['url_stripped'])).toEqual(['rewrite_added_link']);
    expect(guard('2 [[K1]] [[K2]]', ['pii_redacted'])).toEqual(['rewrite_redacted']);
  });
});

describe('rewriteDraft', () => {
  it('sends only the masked draft, puts links and numbers back, and logs nothing', async () => {
    const log = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    answer('Please call [[K1]] or open [[K2]].');
    const result = await rewriteDraft(member, CONV, 'grammar', 'pls cal 9876543210 or open https://a.example/x?t=1');
    expect(result).toEqual({ ok: true, text: 'Please call 9876543210 or open https://a.example/x?t=1.', guardFlags: [] });
    const args = h.runAiTask.mock.calls[0][0];
    expect(args).toMatchObject({ feature: 'rewrite', audience: 'customer', allowedUrls: [], conversationId: CONV, ...member });
    expect(args.untrusted).toEqual([{ source: 'crm', text: 'pls cal [[K1]] or open [[K2]]', label: 'staff draft to rewrite' }]);
    expect(JSON.stringify(args)).not.toMatch(/98765|a\.example/);
    expect(h.loadTranscript).toHaveBeenCalledWith(expect.objectContaining({ ...member, conversationId: CONV, maxMessages: 1 }));
    for (const spy of log) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  });

  it('stops before the model when the chat, the switch, the tone or the prompt is missing', async () => {
    h.loadTranscript.mockResolvedValueOnce(null);
    expect(await rewriteDraft(member, CONV, 'grammar', 'hi')).toMatchObject({ ok: false, reason: 'not_found' });
    h.available.mockResolvedValueOnce({ ok: false, reason: 'quota' });
    expect(await rewriteDraft(member, CONV, 'grammar', 'hi')).toMatchObject({ ok: false, reason: 'quota' });
    expect(await rewriteDraft(member, CONV, 'brand', 'hi')).toMatchObject({ ok: false, reason: 'feature_off' });
    expect(await rewriteDraft(member, CONV, 'custom', 'hi', PROMPT)).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await rewriteDraft(member, CONV, 'grammar', 'hi [[K1]]')).toMatchObject({ ok: false, reason: 'guard_blocked' });
    expect(h.runAiTask).not.toHaveBeenCalled();
  });

  it('uses the brand tone and the saved prompt as the style', async () => {
    answer('Hello');
    h.settings.mockResolvedValue({ rewrite_brand_tone: 'Warm and direct' });
    h.prompts.mockResolvedValue([{ id: PROMPT, label: 'Remind', instruction: 'As a payment reminder' }]);
    await rewriteDraft(member, CONV, 'brand', 'hi');
    await rewriteDraft(member, CONV, 'custom', 'hi', PROMPT);
    expect(h.runAiTask.mock.calls[0][0].system).toContain('Warm and direct');
    expect(h.runAiTask.mock.calls[1][0].system).toContain('As a payment reminder');
    expect(h.prompts).toHaveBeenCalledWith({}, member.accountId);
  });

  it.each([
    ['Your order has been shiped. Thank you!', 'Your order has been shipped. Thank you!', 'order_shipped'],
    ['We have received your payment, thanks', 'Thank you! We have received your payment.', 'payment_confirmed'],
    ['Your refund has been processed', 'Your refund has been processed.', 'refund_processed'],
  ])('keeps a status the member typed: %j', async (draft, output) => {
    answer(output);
    expect(await rewriteDraft(member, CONV, 'grammar', draft)).toMatchObject({ ok: true, text: output });
  });

  it('tells runAiTask which statuses the member typed, and refuses one the model added', async () => {
    answer('Your payment has been received and your order has been shipped.');
    expect(await rewriteDraft(member, CONV, 'friendlier', 'your payment has been received'))
      .toEqual({ ok: false, reason: 'guard_blocked', guardFlags: ['rewrite_added_claim'] });
    expect(new Set(h.runAiTask.mock.calls[0][0].allowedClaims)).toEqual(new Set(['payment_confirmed']));
  });

  it('refuses a medical statement in the draft before the model, and a dose that appears with the numbers back', async () => {
    for (const draft of ['Take 500 mg twice daily', 'Take 1000 mg daily', 'You have an infection. Your order has been shipped.'])
      expect(await rewriteDraft(member, CONV, 'grammar', draft)).toEqual({ ok: false, reason: 'guard_blocked', guardFlags: ['rewrite_claim_in_draft'] });
    expect(h.runAiTask).not.toHaveBeenCalled();
    // Also with Fix grammar, which may show any status.
    answer('Take [[K1]] mg');
    expect(await rewriteDraft(member, CONV, 'grammar', 'the 1000 mg bottle')).toMatchObject({ ok: false, guardFlags: ['rewrite_added_claim'] });
  });

  it('refuses an unsafe answer and passes a fallback on', async () => {
    answer('Hello, pay at evil.example');
    expect(await rewriteDraft(member, CONV, 'friendlier', 'hi')).toEqual({ ok: false, reason: 'guard_blocked', guardFlags: ['rewrite_added_link'] });
    h.runAiTask.mockResolvedValue({ ok: false, reason: 'timeout', guardFlags: [] });
    expect(await rewriteDraft(member, CONV, 'friendlier', 'hi')).toEqual({ ok: false, reason: 'timeout', guardFlags: [] });
  });
});

describe('rewriteAvailability', () => {
  it('makes no query while the deployment switch is off', async () => {
    vi.stubEnv('AI_REWRITE_ENABLED', '');
    expect(await rewriteAvailability(member)).toEqual({ ok: false, reason: 'deployment_off', dictation: false, brand_tone: false, prompts: [] });
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('offers labels only, and dictation even without an AI key', async () => {
    h.settings.mockResolvedValue({ rewrite_enabled: true, rewrite_brand_tone: 'Warm' });
    h.prompts.mockResolvedValue([{ id: PROMPT, position: 0, label: 'Remind', instruction: 'secret' }]);
    expect(await rewriteAvailability(member)).toEqual({ ok: true, reason: null, dictation: true, brand_tone: true, prompts: [{ id: PROMPT, label: 'Remind' }] });
    h.available.mockResolvedValue({ ok: false, reason: 'not_configured' });
    expect(await rewriteAvailability(member)).toEqual({ ok: false, reason: 'not_configured', dictation: true, brand_tone: false, prompts: [] });
    h.can.mockResolvedValue(false);
    expect((await rewriteAvailability(member)).dictation).toBe(false);
  });
});

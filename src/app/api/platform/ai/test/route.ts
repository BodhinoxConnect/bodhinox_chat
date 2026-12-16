// POST /api/platform/ai/test (super_admin: permission 'ai_settings'; MFA-recent, CSRF-checked, 10 a
//   minute) - { kind, provider, model, baseUrl?, apiKey? }: one tiny real call (a one-word chat reply or
//   one embedding) with the new key, or with the stored key when the provider and endpoint are the same.
//   Saves nothing. 200 { ok: true }; 400 invalid / ai_key_required / ai_test_<reason>.

import { NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/errors';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { parsePlatformAiTest, storedPlatformAiKey, testPlatformAi } from '@/lib/platform/ai';
import { checkRateLimit } from '@/lib/rate-limit';
import { aiTestFailure } from '../test-failure';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    if (!(await checkRateLimit(`platform:ai-test:${admin.userId}`, { limit: 10, windowMs: 60_000 })).success)
      throw new AuthError('Too many requests. Try again shortly.', 429, 'rate_limited');
    const input = parsePlatformAiTest(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    const apiKey = input.apiKey ?? (await storedPlatformAiKey(input));
    if (!apiKey) return NextResponse.json({ error: 'ai_key_required', code: 'ai_key_required' }, { status: 400, headers: noStore });
    try {
      await testPlatformAi({ ...input, apiKey });
    } catch (error) {
      return aiTestFailure(error);
    }
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

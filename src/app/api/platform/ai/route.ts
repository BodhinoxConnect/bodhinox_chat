// GET /api/platform/ai (super_admin: permission 'ai_settings'; 404 for everyone else and without
//   PLATFORM_DATABASE_URL) - 200 { settings, envFallback }: per kind (chat, embedding) the provider,
//   model, endpoint, status, whether a key is set and its last 4 characters, who changed it and when;
//   envFallback says whether the environment holds a key for a kind with no row. Never a key.
// PUT /api/platform/ai (same, MFA-recent, CSRF-checked, rate-limited) - { kind, provider, model,
//   baseUrl?, apiKey? (new key; omitted keeps the stored one), status, keepPreviousHours, reason }:
//   when the result is active, one tiny real call with the new (or stored) key runs first and nothing is
//   saved if it fails. Audited 'ai_settings.changed'. 200 { changed, settings }; 400 invalid /
//   ai_key_required / invalid_ai_settings / reason_required / ai_test_<reason>.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import {
  listPlatformAiSettings, parsePlatformAiSettings, platformAiEnvFallback, savePlatformAiSettings, storedPlatformAiKey, testPlatformAi,
} from '@/lib/platform/ai';
import { aiTestFailure } from './test-failure';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_settings' });
    return NextResponse.json({ settings: await listPlatformAiSettings(), envFallback: platformAiEnvFallback() }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    const input = parsePlatformAiSettings(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    if (input.status === 'active') {
      const apiKey = input.apiKey ?? (await storedPlatformAiKey(input));
      if (!apiKey) return NextResponse.json({ error: 'ai_key_required', code: 'ai_key_required' }, { status: 400, headers: noStore });
      try {
        await testPlatformAi({ ...input, apiKey });
      } catch (error) {
        return aiTestFailure(error);
      }
    }
    return NextResponse.json(await savePlatformAiSettings(admin, input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

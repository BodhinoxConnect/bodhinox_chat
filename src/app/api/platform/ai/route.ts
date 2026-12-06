// GET /api/platform/ai (super_admin: permission 'ai_settings'; 404 for everyone else and without
//   PLATFORM_DATABASE_URL) - 200 { settings, envFallback }: per kind (chat, embedding) the provider,
//   model, endpoint, status, whether a key is set and its last 4 characters, who changed it and when;
//   envFallback says whether the environment holds a key for a kind with no row; chatFailures lists the
//   last 7 days' failed Bodhinox AI chat calls per workspace, day and reason code (no content). Never a key.
// PUT /api/platform/ai (same, MFA-recent, CSRF-checked, rate-limited) - { kind, provider, model,
//   baseUrl?, apiKey? (new key; omitted keeps the stored one), status, keepPreviousHours, reason }:
//   when the result is active, one tiny real call with the new (or stored) key runs first and nothing is
//   saved if it fails. Audited 'ai_settings.changed'. An active embedding save that would re-index
//   workspaces (their vectors were made by another model; GET /api/platform/ai/reindex?model=) needs
//   confirm: <the model, typed>, checked before the test call; the save then queues one re-index job per
//   workspace in its transaction. 200 { changed, settings, reindexQueued }; 400 invalid /
//   ai_key_required / invalid_ai_settings / reason_required / ai_test_<reason>; 409
//   reindex_confirmation_required.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import {
  embeddingReindexCount, listPlatformAiSettings, listPlatformChatFailures, parsePlatformAiSettings, platformAiEnvFallback, savePlatformAiSettings, storedPlatformAiKey,
  testPlatformAi,
} from '@/lib/platform/ai';
import { aiTestFailure } from './test-failure';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_settings' });
    const [settings, chatFailures] = await Promise.all([listPlatformAiSettings(), listPlatformChatFailures()]);
    return NextResponse.json({ settings, envFallback: platformAiEnvFallback(), chatFailures }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    const body = await request.json().catch(() => null);
    const { confirm, ...rest } = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : { confirm: undefined };
    const input = parsePlatformAiSettings(body && typeof body === 'object' && !Array.isArray(body) ? rest : null);
    if (!input || (confirm !== undefined && typeof confirm !== 'string')) {
      return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    }
    // Re-indexing workspaces costs real money and time: the model name must be typed to confirm.
    const typed = typeof confirm === 'string' ? confirm.trim() : null;
    if (input.kind === 'embedding' && input.status === 'active' && typed !== input.model
      && (await embeddingReindexCount(input.model)) > 0) {
      return NextResponse.json({ error: 'reindex_confirmation_required', code: 'reindex_confirmation_required' },
        { status: 409, headers: noStore });
    }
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

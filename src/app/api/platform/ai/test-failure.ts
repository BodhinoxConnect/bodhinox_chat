import { NextResponse } from 'next/server';
import { AiError } from '@/lib/ai/types';

/** Why a test call failed, as a fixed code the console translates; the provider's own text is not passed on. */
export const AI_TEST_REASONS = ['invalid_key', 'rate_limited', 'timeout', 'network', 'blocked_url', 'invalid_base_url', 'embedding_dimensions',
  'ai_disabled', 'provider_error'] as const;

export function aiTestFailure(error: unknown): NextResponse {
  if (!(error instanceof AiError)) console.error('Platform AI test failed', error instanceof Error ? error.name : 'unknown');
  const reason = error instanceof AiError && (AI_TEST_REASONS as readonly string[]).includes(error.code) ? error.code : 'failed';
  const code = `ai_test_${reason}`;
  return NextResponse.json({ error: code, code }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
}

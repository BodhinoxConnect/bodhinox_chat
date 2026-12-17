// What both speech-to-text adapters share. A refusal becomes a code only: the provider's answer can repeat what was said.

import type { AiUsage } from '../types';
import { fetchWithRetry, retryableStatus } from '../providers/shared';
import { TranscribeError } from './errors';

/** What the model answers when there is no speech (Gemini; OpenAI answers with an empty text). */
export const NO_SPEECH = '[[NO_SPEECH]]';

export interface AdapterInput { bytes: Uint8Array; mime: string; ext: string; model: string; apiKey: string; timeoutMs: number; cutOffIsFinal?: boolean }
export interface AdapterResult {
  text: string;
  language: string | null;
  /** Null when the provider reported none, or only a duration (`seconds`). */
  usage: AiUsage | null;
  seconds: number | null;
}

const isTimeout = (error: unknown) => error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');

/** POSTs to the provider and returns its JSON object, or throws a TranscribeError. */
export async function callProvider(url: string, init: Pick<RequestInit, 'headers' | 'body'>, timeoutMs: number): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchWithRetry(url, { ...init, method: 'POST', redirect: 'manual' }, timeoutMs);
  } catch (error) {
    throw new TranscribeError(isTimeout(error) ? 'timeout' : 'unavailable');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new TranscribeError(retryableStatus(res.status) ? 'unavailable' : 'provider_error');
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    throw new TranscribeError(isTimeout(error) ? 'timeout' : 'provider_error');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TranscribeError('provider_error');
  return body as Record<string, unknown>;
}

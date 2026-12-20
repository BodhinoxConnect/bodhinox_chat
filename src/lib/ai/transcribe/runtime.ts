// The speech-to-text provider, set by environment variables on web and worker. It always runs on Bodhinox's key, whatever
// chat provider or key the workspace has. Server only: the key never leaves this process and is never logged.

import { geminiApiKey } from '../gemini-key';

export type TranscribeProvider = 'openai' | 'gemini';
export interface TranscribeRuntime { provider: TranscribeProvider; apiKey: string; model: string; maxSeconds: number }

export const DEFAULT_OPENAI_TRANSCRIBE_MODEL = 'gpt-transcribe';
const DEFAULT_MAX_SECONDS = 300;

/** The longest voice note written out (AI_TRANSCRIBE_MAX_SECONDS, 10 to 900 seconds, 300 by default). */
function maxSeconds(): number {
  const raw = Number(process.env.AI_TRANSCRIBE_MAX_SECONDS?.trim() || DEFAULT_MAX_SECONDS);
  return Number.isFinite(raw) ? Math.min(900, Math.max(10, Math.floor(raw))) : DEFAULT_MAX_SECONDS;
}

/** The configured provider, or null when the provider, its key or (Gemini) its model is missing or unknown. */
export function transcribeRuntime(): TranscribeRuntime | null {
  const provider = process.env.AI_TRANSCRIBE_PROVIDER?.trim();
  if (provider !== 'openai' && provider !== 'gemini') return null;
  const apiKey = process.env.AI_TRANSCRIBE_API_KEY?.trim() || (provider === 'gemini' ? geminiApiKey() : '');
  const model = process.env.AI_TRANSCRIBE_MODEL?.trim() || (provider === 'openai' ? DEFAULT_OPENAI_TRANSCRIBE_MODEL : '');
  if (!apiKey || !/^[A-Za-z0-9._:-]{1,100}$/.test(model)) return null;
  return { provider, apiKey, model, maxSeconds: maxSeconds() };
}

export const transcribeConfigured = (): boolean => transcribeRuntime() !== null;

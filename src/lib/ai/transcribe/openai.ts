// OpenAI speech to text: POST /v1/audio/transcriptions (multipart). Usage comes as tokens or as a duration.

import { normalizeUsage } from '../providers/shared';
import { callProvider, type AdapterInput, type AdapterResult } from './adapter';
import { TranscribeError } from './errors';

const OPENAI_TRANSCRIPTIONS = 'https://api.openai.com/v1/audio/transcriptions';

export async function transcribeOpenAi(input: AdapterInput): Promise<AdapterResult> {
  const form = new FormData();
  form.set('file', new Blob([Uint8Array.from(input.bytes)], { type: input.mime }), `voice.${input.ext}`);
  form.set('model', input.model);
  form.set('response_format', 'json');
  const data = await callProvider(OPENAI_TRANSCRIPTIONS, { headers: { Authorization: `Bearer ${input.apiKey}` }, body: form }, input.timeoutMs);
  // This API answers with no finish reason, so a text cut off by the model cannot be told from a whole one.
  if (typeof data.text !== 'string') throw new TranscribeError('provider_error');
  const code = Array.isArray(data.languages) ? (data.languages[0] as { code?: unknown } | undefined)?.code : undefined;
  const usage = (data.usage ?? {}) as { type?: unknown; input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown; seconds?: unknown };
  const byDuration = usage.type === 'duration';
  return {
    text: data.text,
    language: typeof code === 'string' ? code : null,
    usage: byDuration ? null : normalizeUsage({ prompt: usage.input_tokens, completion: usage.output_tokens, total: usage.total_tokens }),
    seconds: byDuration && typeof usage.seconds === 'number' && usage.seconds >= 0 ? usage.seconds : null,
  };
}

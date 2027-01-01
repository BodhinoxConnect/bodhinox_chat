// The one speech-to-text module (v1.5-a). Takes audio bytes, returns what was said; knows nothing of messages or the inbox,
// so call recordings can use it too. Every call passes the AI kill switch and is metered: one helper credit (a quarter),
// its tokens, and the workspace's own token cap. Audio, text, keys and provider messages are never logged.

import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { failAi, reserveAi, settleAi, type AiReservation } from '../budget';
import { assertProviderCallAllowed } from '../gate';
import { AiMemberLimitError } from '../member-limits';
import { testTransport } from '../providers/fake';
import { AiError } from '../types';
import { usageLog } from '../usage';
import { NO_SPEECH, type AdapterResult } from './adapter';
import { MAX_AUDIO_BYTES, overLength, sniffAudio } from './audio';
import { audioLength } from './audio-length';
import { TranscribeError } from './errors';
import { transcribeGemini } from './gemini';
import { transcribeOpenAi } from './openai';
import { transcribeRuntime, type TranscribeProvider } from './runtime';

export { TranscribeError, TRANSCRIBE_ERROR_CODES, type TranscribeErrorCode } from './errors';

/** Longest text kept unless the caller says otherwise (the message_transcripts CHECK). */
export const MAX_TRANSCRIPT_CHARS = 20_000;
/** Audio tokens per second, Google's published figure; used for the hold and when a provider reports no tokens. */
const TOKENS_PER_SECOND = 32;
const OUTPUT_TOKEN_ROOM = 2_000;
/** The tokens held for audio of this length; 0 when it is not known yet: the least any call holds. */
export const transcribeHoldTokens = (seconds: number): number => Math.ceil(TOKENS_PER_SECOND * seconds) + OUTPUT_TOKEN_ROOM;
const PROVIDER_TIMEOUT_MS = 60_000;
/** Length of a file whose frames cannot be read and whose provider reports none: a usual voice bitrate (32 kbit/s). */
const ASSUMED_BYTES_PER_SECOND = 4_096;

export interface TranscribeInput {
  accountId: string;
  /** The source event this call meters once, the same on every retry (a job passes `task:<job id>`). */
  sourceKey: string;
  bytes: Uint8Array;
  conversationId: string | null;
  /** The team member who asked (their own AI limit); null for automatic work. */
  memberId: string | null;
  /** Another limit than AI_TRANSCRIBE_MAX_SECONDS. */
  maxSeconds?: number;
  /**
   * How long our own records say the audio is. Used only when its frames cannot be read (a browser's WebM states no
   * length), in place of the bound from its size. Never pass a length that the file or a customer states.
   */
  durationSeconds?: number;
  timeoutMs?: number;
  maxChars?: number;
  /** A transcript cut off at the model's output limit is 'too_long' for good, not worth another try. */
  cutOffIsFinal?: boolean;
}
export interface Transcript {
  /** What was said; '' when there is no speech. */
  text: string;
  language: string | null;
  provider: TranscribeProvider;
  model: string;
  durationSeconds: number | null;
}

/** The failure as the metering code reads it: a timeout or server error may be billed, a refusal is not. */
function billingError(error: unknown): AiError | null {
  if (!(error instanceof TranscribeError)) return null;
  if (error.code === 'timeout') return new AiError('timeout', { code: 'timeout', status: 504 });
  return new AiError(error.code, { code: error.code, status: error.code === 'unavailable' || error.billed ? 502 : 400 });
}

function cleanText(raw: string, maxChars: number): string {
  const text = raw.replace(/\u0000/g, '').trim();
  if (text === NO_SPEECH) return '';
  // Never ends on half a character.
  return text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '').trim();
}

/** Writes out one audio file. Throws TranscribeError; a database error passes through. */
export async function transcribeAudio(input: TranscribeInput, db: PrismaClient = getWorkerPrisma()): Promise<Transcript> {
  try {
    assertProviderCallAllowed();
  } catch (error) {
    throw error instanceof AiError ? new TranscribeError('switched_off') : error;
  }
  const runtime = transcribeRuntime();
  if (!runtime) throw new TranscribeError('not_configured');
  const { provider, model, apiKey } = runtime;
  const { bytes } = input;
  if (bytes.length > MAX_AUDIO_BYTES) throw new TranscribeError('too_large');
  const audio = sniffAudio(bytes);
  // Raw AAC (ADTS) is not on OpenAI's list of formats.
  if (!audio || audio === 'unsupported' || (audio.kind === 'aac' && provider === 'openai')) throw new TranscribeError('unsupported');
  const maxSeconds = input.maxSeconds ?? runtime.maxSeconds;
  const read = audioLength(bytes, audio.kind);
  const length = !read.measured && input.durationSeconds !== undefined ? { seconds: input.durationSeconds, measured: false, heldSeconds: input.durationSeconds } : read;
  if (overLength(bytes, length, maxSeconds)) throw new TranscribeError('too_long');

  // Held for more than the measured length where frames can be packed (audio-length.ts); what counts afterwards is the usage itself.
  const audioTokens = Math.ceil(TOKENS_PER_SECOND * length.seconds);
  let reservation: AiReservation;
  try {
    reservation = await reserveAi(input.accountId, input.sourceKey,
      { site: 'transcription', tokens: transcribeHoldTokens(length.heldSeconds), workspaceCap: true, keySource: 'platform', memberId: input.memberId }, db);
  } catch (error) {
    if (error instanceof AiMemberLimitError) throw new TranscribeError('member_limit');
    throw error instanceof PlanLimitError ? new TranscribeError('quota') : error;
  }

  let result: AdapterResult;
  try {
    const call = { bytes, mime: audio.mime, ext: audio.ext, model, apiKey, timeoutMs: input.timeoutMs ?? PROVIDER_TIMEOUT_MS, cutOffIsFinal: input.cutOffIsFinal };
    const fake = testTransport();
    if (fake) {
      if (!fake.transcribe) throw new Error('The AI test transport has no transcribe method');
      result = await fake.transcribe({ provider, model, mime: audio.mime, byteLength: bytes.length });
    } else {
      result = await (provider === 'openai' ? transcribeOpenAi(call) : transcribeGemini(call));
    }
  } catch (error) {
    // Counted in characters, four to a token; the length, not the wider hold.
    await failAi(reservation, billingError(error), audioTokens * 4);
    throw error;
  }

  const seconds = length.measured ? length.seconds : result.seconds ?? input.durationSeconds ?? null;
  const text = cleanText(result.text, input.maxChars ?? MAX_TRANSCRIPT_CHARS);
  const estimatedSeconds = seconds ?? bytes.length / ASSUMED_BYTES_PER_SECOND;
  const log = usageLog({ conversationId: input.conversationId, mode: 'transcribe', provider, model, usage: result.usage,
    estimate: { promptChars: Math.ceil(TOKENS_PER_SECOND * estimatedSeconds) * 4, outputChars: text.length } });
  await settleAi(reservation, { tokens: log.totalTokens, log: { ...log, keySource: 'platform' } });
  return { text, language: result.language, provider, model, durationSeconds: seconds === null ? null : Math.min(36_000, Math.round(seconds)) };
}

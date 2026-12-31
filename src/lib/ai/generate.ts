import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs } from './defaults'
import { NO_ANSWER_SENTINEL } from './confidence'
import { generateOpenAi } from './providers/openai'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'
import { generateGemini } from './providers/gemini'
import { extractAction } from './reply-actions'
import { assertProviderCallAllowed } from './gate'
import { testTransport } from './providers/fake'
import { recordPlatformChatFailure } from './platform-alert'
import { recordWorkspaceKeyFailure } from './workspace-key-alert'

export { setAiTransportForTests } from './providers/fake'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
  /** Output token cap. Omit for chat replies (MAX_OUTPUT_TOKENS); JSON generators pass more. */
  maxOutputTokens?: number
  /** Per-call timeout; defaults to AI_REQUEST_TIMEOUT_MS (aiRequestTimeoutMs). */
  timeoutMs?: number
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure, and
 * `AiError` ai_disabled (503) before any request while the deployment kill
 * switch AI_ENABLED is off (see gate.ts). A failure on the workspace's own key
 * is counted for its admins (workspace-key-alert.ts) and thrown unchanged, except
 * a timeout of the caller's own shorter limit: a healthy, slower model does that too.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  assertProviderCallAllowed()
  if (args.config.keyMode !== 'managed') {
    try {
      return await generateOnce(args)
    } catch (error) {
      // Not Gemini's server key, nor the bare config of a key check (no keySource).
      if (args.config.keySource === 'workspace' && !hitShorterLimit(args, error)) await recordWorkspaceKeyFailure(args.config.accountId ?? null, error)
      throw error
    }
  }
  // Bodhinox AI (the platform chat key): a refused key is retried once on the replaced key while its
  // rotation window is open; any failure is recorded for the platform console (reason code only) and
  // thrown, so the caller hands the chat to a person. Never another model or the workspace's key.
  try {
    return await generateOnce(args)
  } catch (error) {
    const previous = args.config.previousApiKey
    if (previous && error instanceof AiError && error.code === 'invalid_key') {
      try {
        return await generateOnce({ ...args, config: { ...args.config, apiKey: previous } })
      } catch (retryError) {
        await recordPlatformChatFailure(args.config.accountId ?? null, retryError)
        throw retryError
      }
    }
    await recordPlatformChatFailure(args.config.accountId ?? null, error)
    throw error
  }
}

/** The call ran out of a limit the caller set below the normal one, so the timeout says nothing about the key. */
const hitShorterLimit = ({ timeoutMs }: GenerateArgs, error: unknown) =>
  error instanceof AiError && error.code === 'timeout' && !!timeoutMs && timeoutMs > 0 && timeoutMs < aiRequestTimeoutMs()

async function generateOnce(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages, maxOutputTokens } = args
  const timeoutMs = args.timeoutMs && args.timeoutMs > 0 ? Math.min(args.timeoutMs, aiRequestTimeoutMs()) : aiRequestTimeoutMs()
  const fake = testTransport()
  if (fake) {
    const result = await fake.chat({ model: config.model, systemPrompt, messages, maxOutputTokens, timeoutMs })
    return parseGeneration(result.text, result.usage)
  }
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl: config.baseUrl,
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  }

  let result: { text: string; usage: AiUsage | null }
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'openai_compatible':
      result = await generateOpenAiCompatible(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    case 'gemini':
      result = await generateGemini(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return parseGeneration(result.text, result.usage)
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  // Providers can put commentary in ordinary content even when separate
  // reasoning is excluded. Withhold the whole turn rather than guessing
  // which part is a safe customer answer.
  // Both control phrases are stripped here, so no caller can ever send
  // a raw [[HANDOFF]] or [[NO_ANSWER]] to a customer.
  const handoff = raw.includes(HANDOFF_SENTINEL)
  const noAnswer = raw.includes(NO_ANSWER_SENTINEL)
  // The [[ACTION {json}]] block (v1.5-d) is always removed too, also when no caller will use it. The control phrases are
  // looked for in the whole output, so a broken block cannot hide a handoff.
  const { text: answer, action, dealStep } = extractAction(raw)
  const text = answer.split(HANDOFF_SENTINEL).join('').split(NO_ANSWER_SENTINEL).join('').trim()
    .replace(/^(?:#{1,6}\s*)?[*_]{0,2}(?:response|reply|final (?:answer|response))[*_]{0,2}\s*:[*_]{0,2}\s*/i, '')
  const plain = text.replace(/[*_`]/g, '')
  const reasoningMarkup = /<\s*\/?\s*(?:think(?:ing)?|analysis|reasoning|scratchpad)\b|\[(?:analysis|reasoning)\]|<\|(?:analysis|channel|im_start|start_header_id)\|>/i
  const reasoningHeading = /(?:^|\n)[\t ]*(?:#{1,6}[\t ]*)?(?:reasoning|analysis|internal notes?|thought process|chain of thought|scratchpad)[\t ]*(?::|\r?$)/im
  const customerAnalysis = /(?:^|[\n.!?])\s*(?:#{1,6}\s*)?(?:(?:note|explanation)\s*:\s*)?the (?:user|customer) (?:appears|seems|is (?:asking|requesting|speaking|switching|writing))\b/i
  if (reasoningMarkup.test(raw) || reasoningHeading.test(plain) || customerAnalysis.test(plain)) {
    return { text: '', handoff: true, usage, ...(noAnswer ? { noAnswer } : {}) }
  }
  return { text, handoff, usage, ...(noAnswer ? { noAnswer } : {}), ...(action && !handoff && !noAnswer ? { action } : {}), ...(dealStep && !handoff && !noAnswer ? { dealStep } : {}) }
}

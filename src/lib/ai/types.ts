// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI or Anthropic.
// ============================================================

import type { ReplyAction } from './reply-actions'

export type AiProvider = 'openai' | 'anthropic' | 'openai_compatible' | 'gemini'

/** Whose key a call runs on: Bodhinox's (managed AI, or Gemini's server key) or the workspace's own. */
export type AiKeySource = 'platform' | 'workspace'
/** ai_configs.key_mode: the workspace's own provider and key, or Bodhinox AI (the platform chat settings). */
export type AiKeyMode = 'own' | 'managed'

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `resolveAiRuntime` (./runtime; `loadAiConfig` delegates to it): for
 * key_mode 'own' the workspace's provider, model and key (Gemini: the
 * server environment's key); for 'managed' the platform chat settings.
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  /** Base URL for OpenAI-compatible providers; null for native providers. */
  baseUrl: string | null
  apiKey: string
  /** Whose key `apiKey` is (usage log key_source; 'workspace' calls cost no AI credits). Absent: as 'workspace' unless Gemini. */
  keySource?: AiKeySource
  /** 'managed': Bodhinox AI on the platform chat key (a failure alerts the platform console). Absent: 'own'. */
  keyMode?: AiKeyMode
  /** The workspace this runtime was resolved for (set by resolveAiRuntime; the platform alert names it). */
  accountId?: string
  /** Managed only: the platform's replaced chat key while its rotation window is open, tried once when the current key is refused. */
  previousApiKey?: string | null
  systemPrompt: string | null
  isActive: boolean
  /** The WhatsApp inbox auto-reply switch (ai_configs.auto_reply_enabled). */
  autoReplyEnabled: boolean
  /** The Instagram inbox auto-reply switch (Stage 2; absent or false = off). */
  instagramAutoReplyEnabled?: boolean
  /** v1.5-i: the website chat AI switch (absent or false = off; also needs WEBCHAT_AI_ENABLED and the widget's ai_replies). */
  webchatAutoReplyEnabled?: boolean
  /** v2.3-g: the Messenger AI switch (absent or false = off; also needs MESSENGER_AUTOMATION_ENABLED and an agent chosen for the Page). */
  messengerAutoReplyEnabled?: boolean
  autoReplyMaxPerConversation: number
  /** Where auto-reply hands a conversation off when the model bails: an
   *  agent's `auth.users.id`, or null to leave it unassigned (drop into
   *  the shared queue). */
  handoffAgentId: string | null
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null
}

/** A single conversation turn in the shape both providers accept. */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

/**
 * Token counts for one provider call, normalized across OpenAI
 * (`prompt`/`completion`) and Anthropic (`input`/`output`). Null when
 * the provider didn't return usage. Logged to `ai_usage_log`.
 */
export interface AiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** Raw text + usage a provider adapter returns before handoff parsing. */
export interface ProviderResult {
  text: string
  usage: AiUsage | null
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
  /** True when the model said the knowledge does not cover the question
   *  (NO_ANSWER_SENTINEL, stripped from `text`). */
  noAnswer?: boolean
  /** The message the model asked for (v1.5-d, stripped from `text`): only with an answer, never with `handoff` or `noAnswer`. */
  action?: ReplyAction
  /** The deal step the model named, D1 to D6 (v3.4-d, stripped from `text`): only with an answer, as `action`. */
  dealStep?: string
  /** Provider token usage for this call, or null when unavailable. */
  usage: AiUsage | null
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, opts: { code?: string; status?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
  }
}

// ------------------------------------------------------------------
// Phase 13: AI business assistant.
// ------------------------------------------------------------------

/** The assistant features that each have a workspace switch (ai_workspace_settings). */
export const AI_ASSIST_FEATURES = ['summary', 'suggest', 'assess', 'insights', 'label', 'translate', 'rewrite', 'call_details', 'crm_proposals'] as const
export type AiAssistFeature = (typeof AI_ASSIST_FEATURES)[number]

/** ai_usage_log.mode values (DB CHECK ai_usage_log_mode_check). 'embedding' is knowledge indexing and search: platform cost only, never credits or the workspace's AI tokens. */
export const AI_USAGE_MODES = ['auto_reply', 'draft', 'summary', 'suggest', 'assess', 'insights', 'label', 'translate', 'rewrite', 'transcribe', 'call_details', 'crm_proposals', 'embedding'] as const
export type AiUsageMode = (typeof AI_USAGE_MODES)[number]

/** Why an assistant task produced no model output (each has an AiFallback.<reason> message). */
export const AI_FALLBACK_REASONS = [
  'deployment_off', 'not_configured', 'feature_off', 'no_permission', 'quota', 'member_limit',
  'timeout', 'provider_error', 'invalid_output', 'guard_blocked',
] as const
export type AiFallbackReason = (typeof AI_FALLBACK_REASONS)[number]

/** Who retrieved knowledge may be shown to: customer-facing text, or staff only. */
export type KnowledgeAudience = 'customer' | 'staff'

/** One knowledge chunk that grounded an answer, as shown next to it. */
export interface KnowledgeCitation {
  chunk_id: string
  document_id: string | null
  source_id: string | null
  title: string | null
  source_url: string | null
}

/** Untrusted text handed to a model, always delimited as data (safety/untrusted.ts). */
export interface UntrustedBlock {
  source: 'customer' | 'knowledge' | 'crm'
  text: string
  /** Optional short label shown inside the block (e.g. "transcript", a document title). */
  label?: string
}

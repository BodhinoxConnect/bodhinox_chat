// Platform AI keys and models (managed AI, PR 3; migration 20270106000000_platform_ai_settings).
//
// The platform's own chat and embedding provider, model, endpoint and key, one row per kind. Keys are
// encrypted here (ENCRYPTION_KEY, the helper ai_configs uses) before they reach the database and are
// decrypted only in this server process; nothing in this file ever returns a key to a caller outside
// the server. Knowledge embeddings use the embedding kind (src/lib/ai/embedding-runtime.ts, PR 4);
// managed chat (PR 5) will use the chat kind.
//
// Console side (super_admin, permission 'ai_settings', through the platform role): listPlatformAiSettings,
// savePlatformAiSettings. Server side (worker role, which the web process also holds):
// platformAiRuntime(kind), cached 60 seconds per process, with an environment fallback when the console
// has no row for that kind (PLATFORM_AI_<KIND>_KEY, _PROVIDER, _MODEL, _BASE_URL).

import { AuthError } from '@/lib/auth/errors';
import { getPlatformPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import { assertProviderCallAllowed } from '@/lib/ai/gate';
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible';
import { testTransport } from '@/lib/ai/providers/fake';
import { providerHttpError, toNetworkError } from '@/lib/ai/providers/shared';
import { AiError } from '@/lib/ai/types';
import { validateAiCredentials } from '@/lib/ai/validate';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import type { PlatformAdmin } from '@/types/platform';
import { platformDbError } from './db';

export const PLATFORM_AI_KINDS = ['chat', 'embedding'] as const;
export type PlatformAiKind = (typeof PLATFORM_AI_KINDS)[number];
export const PLATFORM_AI_PROVIDERS = { chat: ['openai', 'anthropic', 'openai_compatible'], embedding: ['openai', 'openai_compatible'] } as const;
export type PlatformAiProvider = 'openai' | 'anthropic' | 'openai_compatible';
export type PlatformAiStatus = 'active' | 'disabled';
/** How long a replaced key keeps working, in hours (0: stops at once). */
export const KEEP_PREVIOUS_HOURS = [0, 1, 24, 72, 168] as const;
/** The knowledge base stores vector(1536); an embedding model must return that many numbers. */
export const EMBEDDING_DIMENSIONS = 1536;
const CACHE_MS = 60_000;
const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';

/** What the console sees: never a key, only whether one is set and its last 4 characters. */
export interface PlatformAiSettingsView {
  kind: PlatformAiKind;
  provider: PlatformAiProvider;
  model: string;
  baseUrl: string | null;
  status: PlatformAiStatus;
  keySet: boolean;
  keyHint: string | null;
  previousKeyHint: string | null;
  previousKeyExpiresAt: string | null;
  keyChangedAt: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface PlatformAiTarget {
  kind: PlatformAiKind;
  provider: PlatformAiProvider;
  model: string;
  baseUrl: string | null;
  /** A new plain key, or null to use the stored one. */
  apiKey: string | null;
}

export interface PlatformAiSettingsInput extends PlatformAiTarget {
  status: PlatformAiStatus;
  keepPreviousHours: number;
  reason: string;
}

/** The server's view for making calls. Server only: holds plain keys. */
export interface PlatformAiRuntime {
  kind: PlatformAiKind;
  provider: PlatformAiProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
  /** The replaced key while its rotation window is open; try it when the current one is refused. */
  previousApiKey: string | null;
  source: 'console' | 'env';
}

// ---------------------------------------------------------------- input

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const KEY = /^[\x21-\x7e]{8,4096}$/;
const isKind = (v: unknown): v is PlatformAiKind => typeof v === 'string' && (PLATFORM_AI_KINDS as readonly string[]).includes(v);
const providerFor = (kind: PlatformAiKind, v: unknown): v is PlatformAiProvider =>
  typeof v === 'string' && (PLATFORM_AI_PROVIDERS[kind] as readonly string[]).includes(v);

/** The endpoint as stored: trimmed, no trailing slash; null for the native providers; undefined when not acceptable. */
export function platformAiBaseUrl(provider: PlatformAiProvider, value: unknown): string | null | undefined {
  const raw = typeof value === 'string' ? value.trim() : value == null ? '' : undefined;
  if (raw === undefined) return undefined;
  if (provider !== 'openai_compatible') return raw ? undefined : null;
  if (!raw || raw.length > 500) return undefined;
  try {
    normalizeOpenAiCompatibleBaseUrl(raw);
  } catch {
    return undefined;
  }
  return raw.replace(/\/+$/, '');
}

function target(b: Record<string, unknown>): PlatformAiTarget | null {
  if (!isKind(b.kind) || !providerFor(b.kind, b.provider) || typeof b.model !== 'string') return null;
  const model = b.model.trim();
  if (!MODEL.test(model)) return null;
  const baseUrl = platformAiBaseUrl(b.provider, b.baseUrl);
  if (baseUrl === undefined) return null;
  let apiKey: string | null = null;
  if (b.apiKey !== undefined && b.apiKey !== null && b.apiKey !== '') {
    if (typeof b.apiKey !== 'string' || !KEY.test(b.apiKey.trim())) return null;
    apiKey = b.apiKey.trim();
  }
  return { kind: b.kind, provider: b.provider, model, baseUrl, apiKey };
}

const plainObject = (raw: unknown, allowed: string[]): Record<string, unknown> | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  return Object.keys(b).every((k) => allowed.includes(k)) ? b : null;
};

/** The Test body: { kind, provider, model, baseUrl?, apiKey? }, or null. */
export function parsePlatformAiTest(raw: unknown): PlatformAiTarget | null {
  const b = plainObject(raw, ['kind', 'provider', 'model', 'baseUrl', 'apiKey']);
  return b ? target(b) : null;
}

/** The save body: the Test body plus { status, keepPreviousHours, reason (10..500) }, or null. The database repeats every check. */
export function parsePlatformAiSettings(raw: unknown): PlatformAiSettingsInput | null {
  const b = plainObject(raw, ['kind', 'provider', 'model', 'baseUrl', 'apiKey', 'status', 'keepPreviousHours', 'reason']);
  if (!b) return null;
  const t = target(b);
  if (!t || (b.status !== 'active' && b.status !== 'disabled') || typeof b.reason !== 'string') return null;
  if (!(KEEP_PREVIOUS_HOURS as readonly unknown[]).includes(b.keepPreviousHours)) return null;
  const reason = b.reason.trim();
  if (reason.length < 10 || reason.length > 500) return null;
  return { ...t, status: b.status, keepPreviousHours: b.keepPreviousHours as number, reason };
}

/** "ends in …abcd": the last 4 characters, the only part of a key ever stored in the clear. */
export const keyHint = (key: string): string => key.slice(-4);

// ---------------------------------------------------------------- console (platform role)

const OWN_ERRORS: Record<string, number> = { invalid_ai_settings: 400, ai_key_required: 400 };

async function call<T>(run: (db: ReturnType<typeof getPlatformPrisma>) => Promise<T>): Promise<T> {
  try {
    return await run(getPlatformPrisma());
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const own = Object.keys(OWN_ERRORS).find((code) => new RegExp(`\\b${code}\\b`).test(message));
    if (own) throw new AuthError(own, OWN_ERRORS[own], own);
    return platformDbError(error);
  }
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

function toView(r: Record<string, unknown>): PlatformAiSettingsView {
  return {
    kind: r.kind as PlatformAiKind, provider: r.provider as PlatformAiProvider, model: String(r.model),
    baseUrl: (r.base_url as string | null) ?? null, status: r.status as PlatformAiStatus, keySet: r.key_set === true,
    keyHint: (r.key_hint as string | null) ?? null, previousKeyHint: (r.previous_key_hint as string | null) ?? null,
    previousKeyExpiresAt: isoOrNull(r.previous_key_expires_at), keyChangedAt: isoOrNull(r.key_changed_at),
    updatedBy: String(r.updated_by), updatedAt: iso(r.updated_at),
  };
}

/** Both kinds as stored (a kind with no row is absent). */
export async function listPlatformAiSettings(): Promise<PlatformAiSettingsView[]> {
  const rows = await call((db) => db.$queryRaw<{ list: Record<string, unknown>[] }[]>`SELECT crm_platform_ai_settings() AS list`);
  return (rows[0]?.list ?? []).map(toView);
}

/** One workspace's failed Bodhinox AI (platform chat key) calls on one day, by reason code. No content. */
export interface PlatformChatFailure {
  accountId: string;
  workspaceName: string;
  day: string;
  code: string;
  failures: number;
  firstAt: string;
  lastAt: string;
}

/** Failed managed chat calls in the last `days` days (1..31), most recent first, at most 200 rows (migration 20270115000000). */
export async function listPlatformChatFailures(days = 7): Promise<PlatformChatFailure[]> {
  const rows = await call((db) => db.$queryRaw<{ list: Record<string, unknown>[] }[]>`SELECT crm_platform_ai_chat_failures(${days}::int) AS list`);
  return (rows[0]?.list ?? []).map((r) => ({
    accountId: String(r.account_id), workspaceName: String(r.workspace_name ?? ''), day: String(r.day), code: String(r.code),
    failures: Number(r.failures), firstAt: iso(r.first_at), lastAt: iso(r.last_at),
  }));
}

/** Whether the environment fallback holds a key for each kind (never the key). */
export function platformAiEnvFallback(env: Record<string, string | undefined> = process.env): Record<PlatformAiKind, boolean> {
  return { chat: envRuntime('chat', env) !== null, embedding: envRuntime('embedding', env) !== null };
}

/**
 * Saves one kind (encrypting a new key here) with a reason and an audit row; changed false when nothing differed.
 * An embedding save that changed an active row queues, in the same transaction, one re-index job per
 * workspace whose vectors another model made (reindexQueued; migration 20270113000000_embedding_model).
 */
export async function savePlatformAiSettings(admin: PlatformAdmin, input: PlatformAiSettingsInput):
  Promise<{ changed: boolean; settings: PlatformAiSettingsView; reindexQueued: number }> {
  const encrypted = input.apiKey ? encrypt(input.apiKey) : null;
  const hint = input.apiKey ? keyHint(input.apiKey) : null;
  const out = await call((db) => db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ result: { changed: boolean; settings: Record<string, unknown> } }[]>`
      SELECT crm_platform_ai_settings_set(${admin.email}::text, ${input.reason}::text, ${input.kind}::text, ${input.provider}::text,
        ${input.model}::text, ${input.baseUrl}::text, ${encrypted}::text, ${hint}::text, ${input.keepPreviousHours}::int,
        ${input.status}::text) AS result`;
    const changed = rows[0].result.changed === true;
    let reindexQueued = 0;
    if (changed && input.kind === 'embedding' && input.status === 'active') {
      const queued = await tx.$queryRaw<{ n: number }[]>`
        SELECT crm_platform_embedding_reindex_queue(${admin.email}::text, ${input.reason}::text) AS n`;
      reindexQueued = Number(queued[0]?.n ?? 0);
    }
    return { changed, settings: toView(rows[0].result.settings), reindexQueued };
  }));
  clearPlatformAiCache(input.kind);
  return out;
}

/** How many workspaces hold knowledge vectors another model made: saving `model` as the embedding model re-indexes them. */
export async function embeddingReindexCount(model: string): Promise<number> {
  const rows = await call((db) => db.$queryRaw<{ n: number }[]>`SELECT crm_platform_embedding_reindex_count(${model}::text) AS n`);
  return Number(rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------- runtime (worker role, server only)

type Row = { provider: string; model: string; base_url: string | null; status: string; api_key: string | null; previous_api_key: string | null };

async function storedRow(kind: PlatformAiKind): Promise<Row | null> {
  const rows = await getWorkerPrisma().$queryRaw<Row[]>`
    SELECT provider, model, base_url, status, api_key, previous_api_key FROM platform_ai_runtime(${kind}::text)`;
  return rows[0] ?? null;
}

function envRuntime(kind: PlatformAiKind, env: Record<string, string | undefined> = process.env): PlatformAiRuntime | null {
  const prefix = `PLATFORM_AI_${kind.toUpperCase()}_`;
  const apiKey = env[`${prefix}KEY`]?.trim() ?? '';
  if (!apiKey) return null;
  const provider = env[`${prefix}PROVIDER`]?.trim() || 'openai';
  const model = env[`${prefix}MODEL`]?.trim() || (kind === 'embedding' ? DEFAULT_EMBEDDING_MODEL : '');
  if (!providerFor(kind, provider) || !MODEL.test(model) || !KEY.test(apiKey)) return null;
  const baseUrl = platformAiBaseUrl(provider, env[`${prefix}BASE_URL`]);
  if (baseUrl === undefined) return null;
  return { kind, provider, model, baseUrl, apiKey, previousApiKey: null, source: 'env' };
}

function decryptOrNull(value: string | null): string | null {
  if (!value) return null;
  try {
    return decrypt(value);
  } catch {
    return null;
  }
}

const cache = new Map<PlatformAiKind, { at: number; value: PlatformAiRuntime | null }>();

/** Forgets the cached runtime (this process only; other processes pick a change up within 60 seconds). */
export function clearPlatformAiCache(kind?: PlatformAiKind): void {
  if (kind) cache.delete(kind);
  else cache.clear();
}

/**
 * The platform's provider, model and plain key for one kind, or null when it has none: the console row,
 * or, when there is no row, the environment fallback. A row set to 'disabled' means none, without
 * fallback. A key that cannot be decrypted (ENCRYPTION_KEY changed) means none and is logged by kind
 * only. Cached 60 seconds; a failed database read is not cached.
 */
export async function platformAiRuntime(kind: PlatformAiKind, now = Date.now()): Promise<PlatformAiRuntime | null> {
  const hit = cache.get(kind);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  let row: Row | null;
  try {
    row = await storedRow(kind);
  } catch (error) {
    console.error('Platform AI settings read failed', kind, error instanceof Error ? error.name : 'unknown');
    return null;
  }
  let value: PlatformAiRuntime | null;
  if (!row) value = envRuntime(kind);
  else if (row.status !== 'active') value = null;
  else {
    const apiKey = decryptOrNull(row.api_key);
    if (!apiKey) console.error('Platform AI key unreadable; check ENCRYPTION_KEY and re-enter it', kind);
    value = apiKey ? { kind, provider: row.provider as PlatformAiProvider, model: row.model, baseUrl: row.base_url, apiKey,
      previousApiKey: decryptOrNull(row.previous_api_key), source: 'console' } : null;
  }
  cache.set(kind, { at: now, value });
  return value;
}

/**
 * The plain stored key for a Test without a new key: only when the stored row has the same provider and
 * endpoint, so a stored key is never sent somewhere else. Uncached. Server only.
 */
export async function storedPlatformAiKey(t: PlatformAiTarget): Promise<string | null> {
  const row = await storedRow(t.kind);
  if (!row || row.provider !== t.provider || (row.base_url ?? null) !== t.baseUrl) return null;
  return decryptOrNull(row.api_key);
}

// ---------------------------------------------------------------- test call

function embeddingsUrl(baseUrl: string | null): string {
  if (!baseUrl) return OPENAI_EMBEDDINGS_URL;
  return normalizeOpenAiCompatibleBaseUrl(baseUrl).replace(/\/chat\/completions$/, '/embeddings');
}

const privateHosts = () => new Set((process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS ?? '').split(',')
  .map((h) => h.trim().toLowerCase()).filter(Boolean));

async function embeddingProbe(model: string, apiKey: string, baseUrl: string | null): Promise<void> {
  assertProviderCallAllowed();
  const fake = testTransport();
  let vector: unknown;
  if (fake) {
    vector = (await fake.embed(['ping']))[0];
  } else {
    const url = embeddingsUrl(baseUrl);
    if (baseUrl && !(await isDeliverableUrl(url, { allowPrivateHosts: privateHosts() }).catch(() => false)))
      throw new AiError('This endpoint is not reachable from the server.', { code: 'blocked_url', status: 400 });
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(aiRequestTimeoutMs()),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: ['ping'] }),
      });
    } catch (error) {
      throw toNetworkError(error);
    }
    if (!res.ok) throw await providerHttpError('Embeddings', res);
    const data = (await res.json().catch(() => null)) as { data?: { embedding?: unknown }[] } | null;
    vector = data?.data?.[0]?.embedding;
  }
  if (!Array.isArray(vector) || !vector.every((x) => typeof x === 'number'))
    throw new AiError('The provider did not return an embedding.', { code: 'provider_error', status: 502 });
  if (vector.length !== EMBEDDING_DIMENSIONS)
    throw new AiError(`This model returns ${vector.length} numbers per text; the knowledge base needs ${EMBEDDING_DIMENSIONS}.`,
      { code: 'embedding_dimensions', status: 400 });
}

/** One tiny real call with this provider, model and plain key: a one-word chat reply, or one embedding. Throws AiError. */
export async function testPlatformAi(t: PlatformAiTarget & { apiKey: string }): Promise<void> {
  if (t.kind === 'embedding') return embeddingProbe(t.model, t.apiKey, t.baseUrl);
  await validateAiCredentials({ provider: t.provider, model: t.model, apiKey: t.apiKey, baseUrl: t.baseUrl, systemPrompt: null,
    isActive: true, autoReplyEnabled: false, autoReplyMaxPerConversation: 1, handoffAgentId: null, embeddingsApiKey: null });
}

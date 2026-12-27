/**
 * What the voice agent may know (ca1-b, design 4.6 and 4.7): its setup and start pack, read once while the phone rings,
 * and one background knowledge lookup. Server only.
 *
 * Only customer knowledge, fixed in code. Never sent: a key, the caller's name, past chats or any contact field. Only on a call that
 * confirmation.ts accepts: the caller's upcoming bookings, for an agent that may change them (ca2-b), and short summaries of the
 * caller's earlier AI calls, for an agent that may look up the caller (memory.ts, ca2-c).
 */
import { z } from 'zod';
import { loadEmbeddingsKey } from '@/lib/ai/config';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { workspaceTimezone } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { DEFAULT_VOICE_LANGUAGE, isVoiceLanguage, voiceSettingsOrDefault, type VoiceLanguage, type VoiceSettings } from '@/lib/voice/config';
import { voiceActionsEnabled, voiceAgentEnabled, voiceCaptureEnabled, voiceLinesEnabled } from '@/lib/voice/flag';
import type { SessionAction } from './actions/run';
import type { TokenRef } from './call-tokens';
import { captureGoals, clip, spokenName, wantedFields, type CaptureGoal } from './capture-fields';
import { offerOptOut } from './dnc';
import { leaveVoiceGate, VoiceRefusal } from './internal-http';
import { readCallMemory, type CallMemory } from './memory';
import { lockOrRefuse, RECORDING_MAX_BYTES } from './recording-upload';
import { voiceInstructs } from './safety/instructs';
import { storedWords, type VoiceWord } from './words';

export const sessionSchema = z.strictObject({});
export const knowledgeSchema = z.strictObject({
  query: z.string().trim().min(1).max(500),
  k: z.int().min(1).max(5).default(3),
});
export type KnowledgeBody = z.infer<typeof knowledgeSchema>;

export const PACK_MAX_ITEMS = 40;
export const PACK_MAX_BYTES = 32 * 1024;
export const PACK_ITEM_CHARACTERS = 1_200;
/** voice_knowledge_pack() returns at most this many rows. */
const PACK_ROWS = 200;
/** The caller must never wait for a lookup. */
export const KNOWLEDGE_WAIT_MS = 1_500;

/** Assumed, owner to confirm. The model id of the voice service's own chat provider, never a workspace's model or key. */
export const VOICE_CHAT_MODEL = 'sarvam-105b-conversations';
/** Assumed, owner to confirm: the agent asks "are you there?" after this much silence. */
export const SILENCE_SECONDS = 6;

/** Assumed wording, owner to confirm. NOT CHECKED YET: a native speaker must read the Hindi and Telugu. Fixed in code, so no workspace can leave the notice out. */
const NOTICES: Record<VoiceLanguage, { named: (name: string) => string; ai_text: string; recording_text: string }> = {
  'en-IN': { named: (name) => `You are speaking with the AI assistant of ${name}.`, ai_text: 'You are speaking with an AI assistant.', recording_text: 'This call is being recorded.' },
  'hi-IN': { named: (name) => `आप ${name} के एआई सहायक से बात कर रहे हैं।`, ai_text: 'आप एक एआई सहायक से बात कर रहे हैं।', recording_text: 'यह कॉल रिकॉर्ड की जा रही है।' },
  'te-IN': { named: (name) => `మీరు ${name} యొక్క ఏఐ సహాయకుడితో మాట్లాడుతున్నారు.`, ai_text: 'మీరు ఒక ఏఐ సహాయకుడితో మాట్లాడుతున్నారు.', recording_text: 'ఈ కాల్ రికార్డ్ చేయబడుతోంది.' },
};

/**
 * ca3-c, what comes after the notices on a call we make, instead of the agent's own greeting ("How can I help you?" is for a caller). Assumed wording,
 * owner to confirm. NOT CHECKED YET: a native speaker must read the Hindi and Telugu.
 */
const OPENINGS: Record<VoiceLanguage, { from: (name: string) => string; ask: string }> = {
  'en-IN': { from: (name) => `I am calling on behalf of ${name}.`, ask: 'Is this a good time to talk?' },
  'hi-IN': { from: (name) => `यह कॉल ${name} की ओर से है।`, ask: 'क्या अभी बात करना ठीक रहेगा?' },
  'te-IN': { from: (name) => `${name} తరఫున ఈ కాల్ చేస్తున్నాను.`, ask: 'ఇప్పుడు మాట్లాడటానికి వీలవుతుందా?' },
};

export interface VoiceSession {
  agent: {
    name: string; instructions: string; greeting: string | null; language: VoiceLanguage; switch_languages: VoiceLanguage[];
    voice_name: string | null; speed: number; formality: string; chat_model: string;
  };
  notice: { ai_text: string; recording_text: string };
  recording: { enabled: boolean; max_bytes: number };
  limits: { max_call_seconds: number; silence_seconds: number };
  knowledge_pack: string[];
  knowledge_cut: boolean;
  /** ca2-b: what this agent may do in this call. Empty while VOICE_ACTIONS_ENABLED is off. */
  actions: SessionAction[];
  /** ca2-c: null unless this agent may look up this caller and an earlier call was found in time. */
  memory: CallMemory | null;
  /** ca2-c: what the agent asks the caller for. Empty while VOICE_CAPTURE_ENABLED is off. */
  capture_goals: CaptureGoal[];
  /** ca2-c: the workspace's own date, YYYY-MM-DD, as the dated actions tell it. A phone call has no actions, and the model knows no date. */
  today: string;
  /** ca2-d: names of the workspace to hear and say correctly. Never for the prompt. */
  words: VoiceWord[];
  /** ca3-d1: missing while VOICE_LINES_ENABLED is off. Whether the caller's number can go on the do-not-call list. */
  opt_out?: 'number' | 'hidden';
}

/** What the caller hears first, word for word. Without a letter or digit in the workspace's name: the sentence without a name. */
export function voiceNotice(language: VoiceLanguage, workspaceName: string | null | undefined): { ai_text: string; recording_text: string } {
  const { named, ai_text, recording_text } = NOTICES[language];
  const name = spokenName(workspaceName);
  return { ai_text: name === null ? ai_text : named(name), recording_text };
}

/** The greeting of a call we make. At most 120 characters of the name, as in the notice. */
export function outboundOpening(language: VoiceLanguage, workspaceName: string | null | undefined): string {
  const { from, ask } = OPENINGS[language], name = spokenName(workspaceName);
  return name === null ? ask : `${from(name)} ${ask}`;
}

const voiceOn = () => voiceAgentEnabled() && aiDeploymentEnabled();
const inWorkspace = <T>(ref: TokenRef, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: ref.accountId, role: 'owner' }, fn, getWorkerPrisma());

/**
 * Fills the start pack in the order of voice_knowledge_pack(). `total` counts every chunk a customer may see. `cut` is true
 * when one of them was left out for lack of room; a chunk that tries to instruct the model is dropped and does not count.
 */
export function buildKnowledgePack(rows: readonly string[], total: number): { pack: string[]; cut: boolean } {
  const pack: string[] = [];
  let bytes = 0, cut = total > rows.length;
  for (const content of rows) {
    if (voiceInstructs(content)) continue;
    const item = clip(content, PACK_ITEM_CHARACTERS), size = Buffer.byteLength(item, 'utf8');
    if (item !== content) cut = true;
    if (pack.length >= PACK_MAX_ITEMS || bytes + size > PACK_MAX_BYTES) {
      cut = true;
      continue;
    }
    pack.push(item);
    bytes += size;
  }
  return { pack, cut };
}

interface AgentRow {
  name: string; instructions: string | null; greeting: string | null; language: string; switch_languages: string[];
  voice_name: string | null; speed: number; formality: string; capture_fields: string[];
}

/** The setup of the token's call. Safe to repeat: it notes at most once that the caller may ask for no more calls (ca3-d1). The token is checked first, so a dead one never hears a 409. */
export async function readSession(ref: TokenRef): Promise<VoiceSession> {
  const { setup, remembered } = await inWorkspace(ref, async (tx): Promise<{ setup: Omit<VoiceSession, 'memory'>; remembered: string | null }> => {
    const { call, token } = await lockOrRefuse(tx, ref, 'session');
    if (!voiceOn()) throw new VoiceRefusal(409, 'voice_off');
    if (call.status !== 'ringing' && call.status !== 'dialing' && call.status !== 'in_progress') throw new VoiceRefusal(409, 'call_closed');
    const [stored] = await tx.$queryRaw<(VoiceSettings & { words: unknown })[]>`SELECT enabled, recording_mode, retention_days, default_max_call_seconds, words
      FROM voice_settings WHERE account_id=${ref.accountId}::uuid`;
    const settings = voiceSettingsOrDefault(stored);
    if (!settings.enabled) throw new VoiceRefusal(409, 'line_off');
    // The agent's own switch counts too: off, it answers nowhere.
    const [agent] = token.agent_id === null ? [] : await tx.$queryRaw<AgentRow[]>`SELECT a.name, a.instructions, p.greeting, p.language, p.switch_languages,
        p.voice_name, p.speed::float8 AS speed, p.formality, p.capture_fields
      FROM voice_agent_profiles p JOIN ai_agents a ON a.account_id=p.account_id AND a.id=p.agent_id
      WHERE p.account_id=${ref.accountId}::uuid AND p.agent_id=${token.agent_id}::uuid AND p.enabled AND a.enabled`;
    if (!agent) throw new VoiceRefusal(409, 'no_agent');
    const [workspace] = await tx.$queryRaw<{ name: string | null }[]>`SELECT name FROM accounts WHERE id=${ref.accountId}::uuid`;
    const rows = await tx.$queryRaw<{ content: string; total: number }[]>`SELECT content, total FROM voice_knowledge_pack(${ref.accountId}::uuid, ${PACK_ROWS}::int)`;
    const { pack, cut } = buildKnowledgePack(rows.map((row) => row.content), rows[0]?.total ?? 0);

    // Loaded only when it is on: the actions bring the booking, deal and send code with them.
    const actions = voiceActionsEnabled() ? await (await import('./actions/run')).sessionActions(tx, call, token.agent_id as string) : [];
    // The phone company may confirm the call later, and only then is an answer stored (postcall.ts): the agent asks either way.
    const goals = voiceCaptureEnabled() ? captureGoals(await wantedFields(tx, ref.accountId, agent.capture_fields)) : [];
    // The list above holds it only for a proven call, an agent it was switched on for and a plan with it. A browser test has no caller.
    const known = call.channel !== 'web_test' && call.contact_id !== null && actions.some((action) => action.name === 'customer_facts');

    // A language that failed its test leaves the list in code, while the profile still names it.
    const language = isVoiceLanguage(agent.language) ? agent.language : DEFAULT_VOICE_LANGUAGE;
    const setup = {
      agent: {
        name: clip(agent.name, 60), instructions: clip(agent.instructions ?? '', 8_000),
        greeting: call.direction === 'outbound' ? outboundOpening(language, workspace?.name) : agent.greeting === null ? null : clip(agent.greeting, 300),
        language, switch_languages: [...new Set(agent.switch_languages)].filter(isVoiceLanguage).filter((other) => other !== language).slice(0, 4),
        voice_name: agent.voice_name, speed: agent.speed, formality: agent.formality, chat_model: VOICE_CHAT_MODEL,
      },
      notice: voiceNotice(language, workspace?.name),
      recording: { enabled: settings.recording_mode === 'on', max_bytes: RECORDING_MAX_BYTES },
      limits: { max_call_seconds: call.max_call_seconds, silence_seconds: SILENCE_SECONDS },
      knowledge_pack: pack, knowledge_cut: cut, actions, capture_goals: goals,
      today: localParts(new Date(), await workspaceTimezone(tx, ref.accountId)).date,
      words: storedWords(stored?.words),
      ...(voiceLinesEnabled() ? { opt_out: await offerOptOut(tx, call) } : {}),
    };
    return { setup, remembered: known ? call.id : null };
  });
  // After the commit: the call is not locked while it reads.
  return { ...setup, memory: remembered === null ? null : await readCallMemory(ref.accountId, remembered) };
}

/** A background lookup in customer knowledge. No transaction stays open while the embeddings provider works. */
export async function searchKnowledge(ref: TokenRef, input: KnowledgeBody): Promise<{ chunks: string[]; partial: boolean }> {
  await inWorkspace(ref, (tx) => lockOrRefuse(tx, ref, 'knowledge'));
  if (!voiceOn()) return { chunks: [], partial: false };
  // The provider may be slow, and a ringing call must not wait for it. A lookup given up on ends by itself.
  leaveVoiceGate();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), KNOWLEDGE_WAIT_MS); });
  const chunks = await Promise.race([lookUp(ref.accountId, input).catch(() => null), late]);
  clearTimeout(timer);
  return chunks === null ? { chunks: [], partial: true } : { chunks: chunks.map((chunk) => clip(chunk, PACK_ITEM_CHARACTERS)), partial: false };
}

async function lookUp(accountId: string, { query, k }: KnowledgeBody): Promise<string[]> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const { key } = await loadEmbeddingsKey(db, accountId).catch(() => ({ key: null }));
  // Here and not in knowledge.ts: live chats use that too.
  return (await retrieveKnowledge(db, accountId, { embeddingsApiKey: key }, query, k, 'customer')).filter((chunk) => !voiceInstructs(chunk));
}

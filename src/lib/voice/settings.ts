/**
 * What an admin decides about AI phone calls (ca1-e, design 3.4 and 3.5): the workspace's settings, an agent's voice profile, and
 * a line's label and agent. Server only.
 *
 * Runs as the app role inside withTenant, so the database checks the workspace and the admin role once more. The routes have
 * checked the switch, the live role and voice.settings. A missing settings or profile row reads as off. Audit rows hold values
 * and field names, never the greeting or a label.
 */
import { can } from '@/lib/auth/permissions';
import type { AccountRole } from '@/lib/auth/roles';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import {
  DEFAULT_VOICE_LANGUAGE, DEFAULT_VOICE_SPEED, isListedSpeed, isListedVoice, isVoiceLanguage, VOICE_LANGUAGES, VOICE_SETTINGS_DEFAULTS,
  voiceConsentNeeded, type VoiceFormality, type VoiceLanguage, type VoiceSettings,
} from '@/lib/voice/config';
import { voiceNotice } from '@/lib/voice/session';

export type VoiceSettingsErrorCode = 'not_found' | 'consent_required' | 'invalid_voice' | 'invalid_speed';

/** A refusal the route may show: a code only. */
export class VoiceSettingsError extends Error {
  readonly status: 400 | 404;
  constructor(readonly code: VoiceSettingsErrorCode) {
    super(code);
    this.name = 'VoiceSettingsError';
    this.status = code === 'not_found' ? 404 : 400;
  }
}

/** The signed-in member, from the live session. */
export interface SettingsMember { accountId: string; userId: string; role: AccountRole }

const audit = (tx: TenantTransaction, ctx: SettingsMember, action: string, resourceId: string | null, metadata: object) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${action}, ${resourceId}, ${JSON.stringify(metadata)}::jsonb)`;

const workspaceName = async (tx: TenantTransaction, accountId: string): Promise<string | null> =>
  (await tx.$queryRaw<{ name: string | null }[]>`SELECT name FROM accounts WHERE id = ${accountId}::uuid`)[0]?.name ?? null;

// ---- workspace settings -------------------------------------------------------------------------------------------

export interface VoiceSettingsView extends VoiceSettings {
  consent_confirmed_at: string | null;
  /** Null when nobody confirmed, or the member's name is gone. */
  consent_confirmed_by_name: string | null;
}

export interface VoiceSettingsPage {
  settings: VoiceSettingsView;
  /** The plan includes AI phone calls. Without it voice can be turned off but not on. */
  plan: boolean;
  workspace_name: string | null;
}

export interface VoiceSettingsInput extends VoiceSettings { consent_confirmed: boolean }

type StoredSettings = VoiceSettings & { consent_confirmed_at: Date | null; consent_confirmed_by_name: string | null };

async function settingsPage(tx: TenantTransaction, accountId: string): Promise<VoiceSettingsPage> {
  const [row] = await tx.$queryRaw<StoredSettings[]>`SELECT s.enabled, s.recording_mode, s.retention_days, s.default_max_call_seconds,
      s.consent_confirmed_at, (SELECT p.full_name FROM profiles p WHERE p.user_id = s.consent_confirmed_by LIMIT 1) AS consent_confirmed_by_name
    FROM voice_settings s WHERE s.account_id = ${accountId}::uuid`;
  return {
    settings: row ? { ...row, consent_confirmed_at: row.consent_confirmed_at?.toISOString() ?? null }
      : { ...VOICE_SETTINGS_DEFAULTS, consent_confirmed_at: null, consent_confirmed_by_name: null },
    plan: (await getEntitlements(tx, accountId)).features.voice_agent === true,
    workspace_name: await workspaceName(tx, accountId),
  };
}

export const getVoiceSettings = (ctx: SettingsMember): Promise<VoiceSettingsPage> =>
  withTenant(ctx, (tx) => settingsPage(tx, ctx.accountId));

/**
 * Saves every field. Turning voice on needs the plan feature (PlanLimitError); turning it off never does. A workspace without
 * the feature that never had voice may store nothing at all: a row alone would show it the screens that are hidden from it
 * (the `voice` key of src/lib/channels/workspace.ts). `consent_required`: voice and recording would both be on without a
 * confirmation that counts (voiceConsentNeeded).
 */
export async function saveVoiceSettings(ctx: SettingsMember, input: VoiceSettingsInput): Promise<VoiceSettingsPage> {
  const { accountId, userId } = ctx;
  const { enabled, recording_mode, retention_days, default_max_call_seconds } = input;
  return withTenant(ctx, async (tx) => {
    // The first save makes the row, so two first saves wait for each other too. A refusal takes it back.
    const created = await tx.$executeRaw`INSERT INTO voice_settings(account_id) VALUES(${accountId}::uuid) ON CONFLICT (account_id) DO NOTHING`;
    const [stored] = await tx.$queryRaw<{ enabled: boolean; recording_mode: 'off' | 'on'; consent_confirmed_at: Date | null }[]>`
      SELECT enabled, recording_mode, consent_confirmed_at FROM voice_settings WHERE account_id = ${accountId}::uuid FOR UPDATE`;
    let needsPlan = enabled && !stored.enabled;
    if (created && !needsPlan) {
      const [old] = await tx.$queryRaw<{ present: boolean }[]>`SELECT EXISTS(SELECT 1 FROM voice_calls WHERE account_id = ${accountId}::uuid) AS present`;
      needsPlan = !old.present;
    }
    if (needsPlan) await requireFeature(tx, accountId, 'voice_agent');
    const confirming = voiceConsentNeeded({ ...stored, consent_confirmed_at: stored.consent_confirmed_at?.toISOString() ?? null }, input);
    if (confirming && !input.consent_confirmed) throw new VoiceSettingsError('consent_required');
    // Recording turned back on while voice is off: the old confirmation stops counting, so turning voice on asks again.
    const forget = !confirming && stored.recording_mode === 'off' && recording_mode === 'on';
    await tx.$executeRaw`UPDATE voice_settings SET enabled = ${enabled}, recording_mode = ${recording_mode}, retention_days = ${retention_days}::int,
        default_max_call_seconds = ${default_max_call_seconds}::int, updated_by = ${userId}::uuid,
        consent_confirmed_at = CASE WHEN ${confirming}::boolean THEN now() WHEN ${forget}::boolean THEN NULL ELSE consent_confirmed_at END,
        consent_confirmed_by = CASE WHEN ${confirming}::boolean THEN ${userId}::uuid WHEN ${forget}::boolean THEN NULL ELSE consent_confirmed_by END
      WHERE account_id = ${accountId}::uuid`;
    await audit(tx, ctx, 'voice.settings.updated', null,
      { enabled, recording_mode, retention_days, default_max_call_seconds, consent_confirmed: confirming });
    return settingsPage(tx, accountId);
  });
}

// ---- an agent's voice profile -------------------------------------------------------------------------------------

export interface VoiceProfile {
  enabled: boolean;
  language: VoiceLanguage;
  switch_languages: VoiceLanguage[];
  /** Null: the tested voice of the language. */
  voice_name: string | null;
  speed: number;
  formality: VoiceFormality;
  greeting: string | null;
  /** Null: the workspace's value. */
  max_call_seconds: number | null;
}

export interface VoiceProfilePage {
  profile: VoiceProfile;
  /** voice.settings: may this member change the profile? */
  can_edit: boolean;
  workspace: { enabled: boolean; default_max_call_seconds: number };
  /** A line answers with this agent. */
  has_line: boolean;
  /** What the caller hears first in each language, word for word (ca1-b). The greeting follows it. */
  openers: Record<VoiceLanguage, string>;
}

type StoredProfile = Omit<VoiceProfile, 'language' | 'switch_languages'> & { language: string; switch_languages: string[] };

const NO_PROFILE: VoiceProfile = {
  enabled: false, language: DEFAULT_VOICE_LANGUAGE, switch_languages: [], voice_name: null, speed: DEFAULT_VOICE_SPEED, formality: 'polite',
  greeting: null, max_call_seconds: null,
};

/** A language, voice or speed that has left the lists reads as its default, as the voice service treats it. */
function listed(row: StoredProfile | undefined): VoiceProfile {
  if (!row) return { ...NO_PROFILE };
  const language = isVoiceLanguage(row.language) ? row.language : DEFAULT_VOICE_LANGUAGE;
  return {
    ...row, language,
    switch_languages: row.switch_languages.filter(isVoiceLanguage).filter((other) => other !== language),
    voice_name: isListedVoice(row.voice_name, language) ? row.voice_name : null,
    speed: isListedSpeed(row.speed) ? row.speed : DEFAULT_VOICE_SPEED,
  };
}

async function storedProfile(tx: TenantTransaction, accountId: string, agentId: string): Promise<StoredProfile | undefined> {
  const [row] = await tx.$queryRaw<StoredProfile[]>`SELECT enabled, language, switch_languages, voice_name, speed::float8 AS speed, formality,
      greeting, max_call_seconds
    FROM voice_agent_profiles WHERE account_id = ${accountId}::uuid AND agent_id = ${agentId}::uuid`;
  return row;
}

async function profilePage(tx: TenantTransaction, ctx: SettingsMember, agentId: string): Promise<VoiceProfilePage> {
  const { settings, workspace_name } = await settingsPage(tx, ctx.accountId);
  const [line] = await tx.$queryRaw<{ used: boolean }[]>`SELECT EXISTS(SELECT 1 FROM voice_lines
    WHERE account_id = ${ctx.accountId}::uuid AND agent_id = ${agentId}::uuid AND deleted_at IS NULL) AS used`;
  const opener = (language: VoiceLanguage) => {
    const notice = voiceNotice(language, workspace_name);
    return settings.recording_mode === 'on' ? `${notice.ai_text} ${notice.recording_text}` : notice.ai_text;
  };
  return {
    profile: listed(await storedProfile(tx, ctx.accountId, agentId)),
    can_edit: await can(tx, ctx, 'voice.settings'),
    workspace: { enabled: settings.enabled, default_max_call_seconds: settings.default_max_call_seconds },
    has_line: line.used,
    openers: Object.fromEntries(VOICE_LANGUAGES.map((language) => [language, opener(language)])) as Record<VoiceLanguage, string>,
  };
}

/** `not_found` for an agent of another workspace, as for one that does not exist. */
export const getVoiceProfile = (ctx: SettingsMember, agentId: string): Promise<VoiceProfilePage> => withTenant(ctx, async (tx) => {
  const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents WHERE account_id = ${ctx.accountId}::uuid AND id = ${agentId}::uuid`;
  if (!agent) throw new VoiceSettingsError('not_found');
  return profilePage(tx, ctx, agentId);
});

/** Needs the plan feature. The database takes wider voices and speeds than ours, and the voice service would silently replace them. */
export async function saveVoiceProfile(ctx: SettingsMember, agentId: string, input: VoiceProfile): Promise<VoiceProfilePage> {
  const { accountId, userId } = ctx;
  if (!isListedVoice(input.voice_name, input.language)) throw new VoiceSettingsError('invalid_voice');
  if (!isListedSpeed(input.speed)) throw new VoiceSettingsError('invalid_speed');
  return withTenant(ctx, async (tx) => {
    // Locked, so the agent stays and two saves of one profile follow each other; a new call may still name the agent.
    const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents
      WHERE account_id = ${accountId}::uuid AND id = ${agentId}::uuid FOR NO KEY UPDATE`;
    if (!agent) throw new VoiceSettingsError('not_found');
    await requireFeature(tx, accountId, 'voice_agent');
    const before = await storedProfile(tx, accountId, agentId) ?? NO_PROFILE;
    await tx.$executeRaw`INSERT INTO voice_agent_profiles(account_id, agent_id, enabled, language, switch_languages, voice_name, speed, formality,
        greeting, max_call_seconds, updated_by)
      VALUES(${accountId}::uuid, ${agentId}::uuid, ${input.enabled}, ${input.language}, ${input.switch_languages}::text[], ${input.voice_name},
        ${input.speed}::float8::numeric(3,2), ${input.formality}, ${input.greeting}, ${input.max_call_seconds}::int, ${userId}::uuid)
      ON CONFLICT (account_id, agent_id) DO UPDATE SET enabled = EXCLUDED.enabled, language = EXCLUDED.language,
        switch_languages = EXCLUDED.switch_languages, voice_name = EXCLUDED.voice_name, speed = EXCLUDED.speed, formality = EXCLUDED.formality,
        greeting = EXCLUDED.greeting, max_call_seconds = EXCLUDED.max_call_seconds, updated_by = EXCLUDED.updated_by`;
    const fields = (Object.keys(NO_PROFILE) as (keyof VoiceProfile)[]).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(input[key]));
    await audit(tx, ctx, 'voice.profile.updated', agentId, { fields });
    return profilePage(tx, ctx, agentId);
  });
}

// ---- lines ----------------------------------------------------------------------------------------------------------

export interface VoiceLineView {
  id: string;
  label: string;
  /** The business's own number, digits with the country code. */
  phone_number: string;
  status: 'pending' | 'active' | 'paused';
  agent: { id: string; name: string } | null;
  /** The agent is switched on and may answer calls. False: calls to this number are refused. */
  agent_answers: boolean;
}

export interface VoiceLinesPage {
  lines: VoiceLineView[];
  /** Every agent of the workspace, to choose from. */
  agents: { id: string; name: string }[];
}

type LineRow = Omit<VoiceLineView, 'agent'> & { agent_id: string | null; agent_name: string | null };

async function readLines(tx: TenantTransaction, accountId: string, lineId: string | null): Promise<VoiceLineView[]> {
  // Columns by name: the app role may not read sip_trunk_id.
  const rows = await tx.$queryRaw<LineRow[]>`SELECT l.id::text AS id, l.label, l.phone_number, l.status, a.id::text AS agent_id, a.name AS agent_name,
      COALESCE(a.enabled AND p.enabled, false) AS agent_answers
    FROM voice_lines l
    LEFT JOIN ai_agents a ON a.account_id = l.account_id AND a.id = l.agent_id
    LEFT JOIN voice_agent_profiles p ON p.account_id = l.account_id AND p.agent_id = l.agent_id
    WHERE l.account_id = ${accountId}::uuid AND l.deleted_at IS NULL AND (${lineId}::uuid IS NULL OR l.id = ${lineId}::uuid)
    ORDER BY l.created_at, l.id`;
  return rows.map(({ agent_id, agent_name, ...line }) => ({ ...line, agent: agent_id === null ? null : { id: agent_id, name: agent_name ?? '' } }));
}

export const listVoiceLines = (ctx: SettingsMember): Promise<VoiceLinesPage> => withTenant(ctx, async (tx) => ({
  lines: await readLines(tx, ctx.accountId, null),
  agents: await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM ai_agents
    WHERE account_id = ${ctx.accountId}::uuid ORDER BY position, created_at, id`,
}));

/** Changes the label, the agent or both; the number, the trunk and the status are ours alone. An absent field stays as it is. */
export async function updateVoiceLine(ctx: SettingsMember, lineId: string,
  change: { label?: string; agent_id?: string | null }): Promise<VoiceLineView> {
  const { accountId } = ctx;
  return withTenant(ctx, async (tx) => {
    // The agent before the line, as deleting an agent locks them.
    if (change.agent_id) {
      const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents
        WHERE account_id = ${accountId}::uuid AND id = ${change.agent_id}::uuid FOR KEY SHARE`;
      if (!agent) throw new VoiceSettingsError('not_found');
    }
    const [stored] = await tx.$queryRaw<{ label: string; agent_id: string | null }[]>`SELECT label, agent_id::text AS agent_id FROM voice_lines
      WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!stored) throw new VoiceSettingsError('not_found');
    const next = { label: change.label ?? stored.label, agent_id: change.agent_id === undefined ? stored.agent_id : change.agent_id };
    await tx.$executeRaw`UPDATE voice_lines SET label = ${next.label}, agent_id = ${next.agent_id}::uuid
      WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid`;
    await audit(tx, ctx, 'voice.line.updated', lineId,
      { fields: (['label', 'agent_id'] as const).filter((key) => stored[key] !== next[key]), agent_id: next.agent_id });
    const [line] = await readLines(tx, accountId, lineId);
    return line;
  });
}

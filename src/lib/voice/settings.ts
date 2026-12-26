/**
 * What an admin decides about AI phone calls (ca1-e, design 3.4 and 3.5): the workspace's settings, an agent's voice profile, and
 * a line's label and agent. Server only. ca3-b, behind voiceLinesEnabled(): what a caller hears when no agent can answer, and giving
 * the number back.
 *
 * Runs as the app role inside withTenant, so the database checks the workspace and the admin role once more. The routes have
 * checked the switch, the live role and voice.settings. A missing settings or profile row reads as off. Audit rows hold values
 * and field names, never the greeting, a label or a number.
 */
import { can } from '@/lib/auth/permissions';
import type { AccountRole } from '@/lib/auth/roles';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { checkRateLimit, type RateLimitOptions } from '@/lib/rate-limit';
import {
  DEFAULT_VOICE_LANGUAGE, DEFAULT_VOICE_SPEED, isListedSpeed, isListedVoice, isVoiceLanguage, VOICE_LANGUAGES, VOICE_SETTINGS_DEFAULTS,
  voiceConsentNeeded, type VoiceFormality, type VoiceLanguage, type VoiceSettings,
} from '@/lib/voice/config';
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { voiceNotice } from '@/lib/voice/session';
import { numberMonthPrice } from '@/lib/voice/wallet/price';

export type VoiceSettingsErrorCode = 'not_found' | 'consent_required' | 'invalid_voice' | 'invalid_speed'
  | 'invalid_forward_number' | 'forward_number_required' | 'last4_mismatch' | 'request_open' | 'request_closed' | 'too_many' | 'terms_changed'
  | 'complaint_closed' | 'complaint_by_staff' | 'no_number' | 'list_busy' | 'from_complaint' | 'country_code_required' | 'invalid_number';

const CONFLICTS: readonly VoiceSettingsErrorCode[] = ['request_open', 'request_closed', 'terms_changed', 'complaint_closed', 'complaint_by_staff',
  'no_number', 'list_busy', 'from_complaint'];

/** A refusal the route may show: a code only. */
export class VoiceSettingsError extends Error {
  readonly status: 400 | 404 | 409 | 429;
  constructor(readonly code: VoiceSettingsErrorCode) {
    super(code);
    this.name = 'VoiceSettingsError';
    this.status = code === 'not_found' ? 404 : CONFLICTS.includes(code) ? 409 : code === 'too_many' ? 429 : 400;
  }
}

/** The signed-in member, from the live session. */
export interface SettingsMember { accountId: string; userId: string; role: AccountRole }

export const audit = (tx: TenantTransaction, ctx: SettingsMember, action: string, resourceId: string | null, metadata: object) =>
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

/** Where a number is, in one word for the customer: a request until its line is there, then the line. */
export type VoiceLineStage = 'requested' | 'needs_customer' | 'checking' | 'connecting' | 'rejected' | 'live' | 'paused' | 'unpaid' | 'giving_back' | 'given_back';

const STAGE = {
  submitted: 'requested', checking: 'checking', needs_customer: 'needs_customer', approved: 'connecting', rejected: 'rejected',
  pending: 'connecting', active: 'live', paused: 'paused',
} as const satisfies Record<string, VoiceLineStage>;

/** `status` is that of a request or of a line. The wish to give a number back counts before everything else. */
export function lineStage(of: { status: keyof typeof STAGE; given_back?: boolean; giving_back?: boolean; unpaid?: boolean | null }): VoiceLineStage {
  if (of.given_back) return 'given_back';
  if (of.giving_back) return 'giving_back';
  return of.unpaid ? 'unpaid' : STAGE[of.status];
}

/** ca3-b. Not in any answer while VOICE_LINES_ENABLED is off. */
export interface VoiceLineOnboarding {
  stage: VoiceLineStage;
  /** What a caller hears when no agent can answer: a message, or the staff phone rings. */
  fallback: 'message' | 'forward';
  /** For admins with voice.settings only. The database lets every member read it, so each route that shows a line must ask for both. */
  forward_number: string | null;
  /** We have tested this very number. Until then callers hear the message. */
  forward_tested: boolean;
  release_requested_at: string | null;
  /** The first day not paid, YYYY-MM-DD. Null: this line pays no rent. */
  rent_paid_to: string | null;
}

export interface VoiceLineView extends Partial<VoiceLineOnboarding> {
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
  /** ca3-b: removed lines whose number the owner asked to give back. */
  former_lines?: { id: string; label: string; phone_number: string; stage: VoiceLineStage }[];
  /** ca3-b: paise for one number and month now, or null while none is charged. */
  rent_paise?: number | null;
}

type LineRow = Omit<VoiceLineView, 'agent' | keyof VoiceLineOnboarding> & Omit<VoiceLineOnboarding, 'stage' | 'release_requested_at'>
  & { agent_id: string | null; agent_name: string | null; release_requested_at: Date | null; unpaid: boolean | null };

async function readLines(tx: TenantTransaction, accountId: string, lineId: string | null): Promise<VoiceLineView[]> {
  const charged = (await numberMonthPrice(tx)) !== null;
  // Columns by name: the app role may not read sip_trunk_id. Unpaid: rent is taken in India time, on the day itself.
  const rows = await tx.$queryRaw<LineRow[]>`SELECT l.id::text AS id, l.label, l.phone_number, l.status, a.id::text AS agent_id, a.name AS agent_name,
      COALESCE(a.enabled AND p.enabled, false) AS agent_answers,
      l.fallback, l.forward_number, COALESCE(l.forward_number = l.forward_allowed_number, false) AS forward_tested, l.release_requested_at,
      l.rent_paid_to::text AS rent_paid_to, ${charged}::boolean AND l.rent_paid_to < (${new Date()}::timestamptz AT TIME ZONE 'Asia/Kolkata')::date AS unpaid
    FROM voice_lines l
    LEFT JOIN ai_agents a ON a.account_id = l.account_id AND a.id = l.agent_id
    LEFT JOIN voice_agent_profiles p ON p.account_id = l.account_id AND p.agent_id = l.agent_id
    WHERE l.account_id = ${accountId}::uuid AND l.deleted_at IS NULL AND (${lineId}::uuid IS NULL OR l.id = ${lineId}::uuid)
    ORDER BY l.created_at, l.id`;
  return rows.map(({ agent_id, agent_name, fallback, forward_number, forward_tested, release_requested_at, rent_paid_to, unpaid, ...line }) => ({
    ...line, agent: agent_id === null ? null : { id: agent_id, name: agent_name ?? '' },
    ...(voiceLinesEnabled() && {
      stage: lineStage({ status: line.status, giving_back: release_requested_at !== null, unpaid }),
      fallback, forward_number, forward_tested, release_requested_at: release_requested_at?.toISOString() ?? null, rent_paid_to,
    }),
  }));
}

async function onboardingPage(tx: TenantTransaction, accountId: string): Promise<Pick<VoiceLinesPage, 'former_lines' | 'rent_paise'>> {
  const removed = await tx.$queryRaw<{ id: string; label: string; phone_number: string; status: VoiceLineView['status']; given_back: boolean }[]>`
    SELECT id::text AS id, label, phone_number, status, provider_released_at IS NOT NULL AS given_back FROM voice_lines
    WHERE account_id = ${accountId}::uuid AND deleted_at IS NOT NULL AND release_requested_at IS NOT NULL ORDER BY deleted_at DESC, id LIMIT 20`;
  return {
    former_lines: removed.map(({ status, given_back, ...line }) => ({ ...line, stage: lineStage({ status, given_back, giving_back: true }) })),
    rent_paise: await numberMonthPrice(tx),
  };
}

export const listVoiceLines = (ctx: SettingsMember): Promise<VoiceLinesPage> => withTenant(ctx, async (tx) => ({
  ...(voiceLinesEnabled() && await onboardingPage(tx, ctx.accountId)),
  lines: await readLines(tx, ctx.accountId, null),
  agents: await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM ai_agents
    WHERE account_id = ${ctx.accountId}::uuid ORDER BY position, created_at, id`,
}));

/** An Indian number in the form of a mobile, as people write it, as digits with 91; else null. 080 landlines have that form too: our test call decides. */
const indianMobile = (text: string): string | null => {
  const [, digits] = /^(?:\+?91|0091|0)?([6-9]\d{9})$/.exec(text.replace(/[\s().-]/g, '')) ?? [];
  return digits ? `91${digits}` : null;
};

/** Per workspace. Each change of a staff phone can tell whether a number is ours, so numbers cannot be tried in bulk. */
const FORWARD_CHANGES: RateLimitOptions = { limit: 10, windowMs: 60 * 60_000 };

/**
 * The staff phone for a live line of this workspace, as digits. A call forwarded to one of our own lines would come back to us, so those are
 * refused, of every workspace: only the worker role may ask that. The refusal is the one for a wrong number and does not say why, but someone
 * who types a good number can guess it. So the line comes first, and changes are few.
 */
async function forwardTarget(ctx: SettingsMember, lineId: string, text: string): Promise<string> {
  const { accountId } = ctx, number = indianMobile(text);
  if (!number) throw new VoiceSettingsError('invalid_forward_number');
  const [line] = await withTenant(ctx, (tx) => tx.$queryRaw<{ forward_number: string | null }[]>`SELECT forward_number FROM voice_lines
    WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND deleted_at IS NULL`);
  if (!line) throw new VoiceSettingsError('not_found');
  if (line.forward_number === number) return number;
  if (!(await checkRateLimit(`voice:forward-number:${accountId}`, FORWARD_CHANGES)).success) throw new VoiceSettingsError('too_many');
  const [ours] = await withTenant({ accountId }, (tx) => tx.$queryRaw<{ yes: boolean }[]>`SELECT crm_voice_number_is_line(${number}) AS yes`, getWorkerPrisma());
  if (ours.yes) throw new VoiceSettingsError('invalid_forward_number');
  return number;
}

/**
 * Changes the label, the agent and (ca3-b) what callers hear when no agent can answer; the number, the trunk and the status are ours alone.
 * An absent field stays as it is. A new forward_number is untested again, because forward_allowed_number stays.
 */
export async function updateVoiceLine(ctx: SettingsMember, lineId: string,
  change: { label?: string; agent_id?: string | null; fallback?: VoiceLineOnboarding['fallback']; forward_number?: string | null }): Promise<VoiceLineView> {
  const { accountId } = ctx;
  const target = typeof change.forward_number === 'string' ? await forwardTarget(ctx, lineId, change.forward_number) : change.forward_number;
  return withTenant(ctx, async (tx) => {
    // The workspace first, as a purge does. The agent before the line, as deleting an agent locks them.
    await tx.$queryRaw`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
    if (change.agent_id) {
      const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents
        WHERE account_id = ${accountId}::uuid AND id = ${change.agent_id}::uuid FOR KEY SHARE`;
      if (!agent) throw new VoiceSettingsError('not_found');
    }
    const [stored] = await tx.$queryRaw<{ label: string; agent_id: string | null; fallback: VoiceLineOnboarding['fallback']; forward_number: string | null }[]>`
      SELECT label, agent_id::text AS agent_id, fallback, forward_number FROM voice_lines
      WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!stored) throw new VoiceSettingsError('not_found');
    const next = {
      label: change.label ?? stored.label, agent_id: change.agent_id === undefined ? stored.agent_id : change.agent_id,
      fallback: change.fallback ?? stored.fallback, forward_number: target === undefined ? stored.forward_number : target,
    };
    const fallbackAsked = change.fallback !== undefined || target !== undefined;
    if (fallbackAsked && next.fallback === 'forward' && next.forward_number === null) throw new VoiceSettingsError('forward_number_required');
    await tx.$executeRaw`UPDATE voice_lines SET label = ${next.label}, agent_id = ${next.agent_id}::uuid, fallback = ${next.fallback},
        forward_number = ${next.forward_number}
      WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid`;
    if (change.label !== undefined || change.agent_id !== undefined) await audit(tx, ctx, 'voice.line.updated', lineId,
      { fields: (['label', 'agent_id'] as const).filter((key) => stored[key] !== next[key]), agent_id: next.agent_id });
    const fields = (['fallback', 'forward_number'] as const).filter((key) => stored[key] !== next[key]);
    if (fields.length) await audit(tx, ctx, 'voice.line.fallback_updated', lineId, { fields, fallback: next.fallback });
    const [line] = await readLines(tx, accountId, lineId);
    return line;
  });
}

/**
 * Staff get their item for a wish from the worker's line check (line-check.ts): the app role cannot write one. One run an hour, just after the hour, so
 * a change of mind within it is no item and nobody can make us ask the phone company again and again. In the transaction of the wish.
 */
export const tellStaff = (tx: TenantTransaction, accountId: string) => {
  const slot = Math.floor(Date.now() / 3_600_000);
  return tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES('voice.line_check', ${accountId}::uuid, '{}'::jsonb, ${`voice-line-check:${accountId}:w${slot}`}, ${new Date((slot + 1) * 3_600_000 + 60_000)}, 5)
    ON CONFLICT(dedupe_key) DO NOTHING`;
};

/**
 * ca3-b: asks us to give the number back, with its last 4 digits as the proof that this line is meant, or takes that back (null). The line
 * works on until we act. Owner only: the route asks for the role, and a trigger refuses anyone else. Asking twice changes nothing.
 */
export async function setVoiceLineRelease(ctx: SettingsMember, lineId: string, last4: string | null): Promise<VoiceLineView> {
  const { accountId, userId } = ctx, wanted = last4 !== null;
  return withTenant(ctx, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`; // First, as a purge does.
    const [stored] = await tx.$queryRaw<{ last4: string; wanted: boolean }[]>`SELECT right(phone_number, 4) AS last4,
        release_requested_at IS NOT NULL AS wanted FROM voice_lines
      WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!stored) throw new VoiceSettingsError('not_found');
    if (wanted && last4 !== stored.last4) throw new VoiceSettingsError('last4_mismatch');
    if (wanted !== stored.wanted) {
      await tx.$executeRaw`UPDATE voice_lines SET release_requested_at = CASE WHEN ${wanted}::boolean THEN now() END,
          release_requested_by = CASE WHEN ${wanted}::boolean THEN ${userId}::uuid END
        WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid`;
      await audit(tx, ctx, wanted ? 'voice.line.release_requested' : 'voice.line.release_cancelled', lineId, {});
      await tellStaff(tx, accountId);
    }
    const [line] = await readLines(tx, accountId, lineId);
    return line;
  });
}

/**
 * Which actions an agent may take during a call (ca2-b). Empty until an admin chooses, so nothing is allowed by itself.
 *
 * The route has checked switch, session, role, permission and rate limit. The agent acts without a member behind it, so a
 * member may switch on only what their custom role lets them do themselves: Use on the area of an action that changes
 * something, View on that of one that reads. Switching off is always allowed.
 */
import { areaRole, requireAreaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { VoiceCaptureError } from '../captures';
import type { SettingsMember } from '../settings';
import { requireVersion, settingsVersion } from '../settings-version';
import { isVoiceActionName, VOICE_ACTION_NAMES, voiceAction, type VoiceActionName } from './registry';

export interface ActionSettingsPage {
  actions: VoiceActionName[];
  can_edit: boolean;
  options: {
    name: VoiceActionName; area: Area; write: boolean;
    /** The workspace's plan has what it needs. */
    available: boolean;
    /** This member may switch it on. */
    can_turn_on: boolean;
  }[];
  /** Of the stored list. A save sends it back. */
  version: string;
}

type ActionMember = SettingsMember & Pick<RoleHolder, 'customRole'>;
const levelOf = (name: VoiceActionName) => (voiceAction(name).write ? 'agent' as const : 'viewer' as const);

async function page(tx: TenantTransaction, ctx: ActionMember, agentId: string): Promise<ActionSettingsPage> {
  const [row] = await tx.$queryRaw<{ allowed_actions: string[] }[]>`SELECT allowed_actions FROM voice_agent_profiles
    WHERE account_id=${ctx.accountId}::uuid AND agent_id=${agentId}::uuid`;
  const { features } = await getEntitlements(tx, ctx.accountId);
  const can_edit = await can(tx, ctx, 'voice.settings');
  return {
    // An action that left the registry is left out.
    actions: (row?.allowed_actions ?? []).filter(isVoiceActionName), can_edit,
    options: VOICE_ACTION_NAMES.map((name) => {
      const { area, write, available } = voiceAction(name), level = areaRole(ctx, area);
      return { name, area, write, available: available(features), can_turn_on: can_edit && level !== null && hasMinRole(level, levelOf(name)) };
    }),
    version: settingsVersion(row?.allowed_actions ?? []),
  };
}

/** `not_found` for an agent of another workspace, as for one that does not exist. */
export const getActionSettings = (ctx: ActionMember, agentId: string): Promise<ActionSettingsPage> => withTenant(ctx, async (tx) => {
  const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents WHERE account_id=${ctx.accountId}::uuid AND id=${agentId}::uuid`;
  if (!agent) throw new VoiceCaptureError('not_found');
  return page(tx, ctx, agentId);
});

/**
 * Needs the plan feature, as the voice profile does. An agent without a profile gets one that is off. Two saves wait for each other at
 * the agent's row, also the first two, and the one with an older `version` gets 409 changed_elsewhere.
 */
export const saveActionSettings = (ctx: ActionMember, agentId: string, actions: VoiceActionName[], version: string): Promise<ActionSettingsPage> => withTenant(ctx, async (tx) => {
  const { accountId, userId } = ctx;
  const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents
    WHERE account_id=${accountId}::uuid AND id=${agentId}::uuid FOR NO KEY UPDATE`;
  if (!agent) throw new VoiceCaptureError('not_found');
  await requireFeature(tx, accountId, 'voice_agent');
  const { actions: before, version: current } = await page(tx, ctx, agentId);
  requireVersion(current, version);
  for (const name of actions) if (!before.includes(name)) requireAreaRole(ctx, voiceAction(name).area, levelOf(name));
  await tx.$executeRaw`INSERT INTO voice_agent_profiles(account_id, agent_id, allowed_actions, updated_by)
    VALUES(${accountId}::uuid, ${agentId}::uuid, ${actions as string[]}::text[], ${userId}::uuid)
    ON CONFLICT (account_id, agent_id) DO UPDATE SET allowed_actions=EXCLUDED.allowed_actions, updated_by=EXCLUDED.updated_by`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${accountId}::uuid, ${userId}::uuid, 'voice.actions.updated', ${agentId}, ${JSON.stringify({ actions, actions_before: before })}::jsonb)`;
  return page(tx, ctx, agentId);
});

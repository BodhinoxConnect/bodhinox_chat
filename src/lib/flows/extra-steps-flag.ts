// A05 and A06 switches for the web and worker, all off (unset or anything but `true`), read at run time.
// Kept in their own light module, like send-failure-flag.ts.
import { smsCampaignsEnabled } from '@/lib/sms/config';

/**
 * FLOW_EXTRA_STEPS_ENABLED: the map pin step, "skip if known", "returning customer". Off, nobody can add or publish
 * one; the engine does not ask, so a live flow that already has a map pin keeps sending it.
 */
export function flowExtraStepsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_EXTRA_STEPS_ENABLED === 'true';
}

/** FLOW_ENTRY_LIMIT_ENABLED: how often one person may enter a flow. Off, limits are ignored. */
export function flowEntryLimitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_ENTRY_LIMIT_ENABLED === 'true';
}

/**
 * A step type nobody may add right now. `send_contact` is already in the database's list
 * (20270412130000), but the engine cannot run it yet, so it is refused whatever the switch says. `send_sms` follows SMS_CAMPAIGNS_ENABLED (v2.3-b).
 */
export function flowStepGatedOff(nodeType: unknown, env: Record<string, string | undefined> = process.env): boolean {
  return nodeType === 'send_contact' || (nodeType === 'send_location' && !flowExtraStepsEnabled(env)) || (nodeType === 'send_sms' && !smsCampaignsEnabled(env));
}

/**
 * FLOW_MANAGE_TOOLS_ENABLED (A06): the workspace's switch for keyword replies, its own order of flows and starred flows
 * (settings.ts). Off, nothing of it is read: the oldest flow answers first and stopped keyword replies answer again.
 */
export function flowManageToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_MANAGE_TOOLS_ENABLED === 'true';
}

/**
 * FLOW_STEP_OPTIONS_ENABLED (A06): a random split with 7 to 12 paths, and the contact's own time zone in a step. Off, no more
 * than 6 paths can be published (a live flow with more goes on) and the time zone tick is ignored.
 */
export function flowStepOptionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_STEP_OPTIONS_ENABLED === 'true';
}

/**
 * INSTAGRAM_REF_EXTRAS_ENABLED (A06): a ref link may carry data after its key (`?ref=<key>=<data>`), and the links get a QR
 * code. Off, a link with data starts nothing and no QR button shows. Here, and not with the Instagram switches, because the
 * dry run may not import those.
 */
export function instagramRefExtrasEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INSTAGRAM_REF_EXTRAS_ENABLED === 'true';
}

/** FLOW_FILES_ENABLED (A06, web only): save flows to a file and load them as drafts (flow-file.ts). Off, both routes answer 404; loaded drafts stay. */
export function flowFilesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_FILES_ENABLED === 'true';
}

/** INBOX_START_AUTOMATION_ENABLED: a member starts a flow, rule or sequence from the chat. Off, the route answers 404 and queued starts end. */
export function inboxStartAutomationEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_START_AUTOMATION_ENABLED === 'true';
}

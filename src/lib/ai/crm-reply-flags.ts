// v3.4-d: the AI and the outside CRM. Two independent switches, exactly `true`, on worker and web, the worker first; no NEXT_PUBLIC twin.

/** AI_CRM_READ_ENABLED: ticked CRM fields and the stage of the open deal reach the AI. Off: the prompt is as it was. */
export function aiCrmReadEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_CRM_READ_ENABLED === 'true'
}

/** AI_DEAL_STAGES_ENABLED: the AI may move a deal along the steps an admin allowed. Off: no step is offered and none is taken. */
export function aiDealStagesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_DEAL_STAGES_ENABLED === 'true'
}

/** AI_CRM_WRITE_ENABLED (v3.4-e): the AI proposes new values for chosen CRM fields. Off: no proposals and no writes; a queued one goes back to waiting. */
export function aiCrmWriteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_CRM_WRITE_ENABLED === 'true'
}

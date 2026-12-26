// A05 switches for the web and worker, both off (unset or anything but `true`), read at run time.
// Kept in their own light module, like send-failure-flag.ts.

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
 * (20270406100000), but the engine cannot run it yet, so it is refused whatever the switch says.
 */
export function flowStepGatedOff(nodeType: unknown, env: Record<string, string | undefined> = process.env): boolean {
  return nodeType === 'send_contact' || (nodeType === 'send_location' && !flowExtraStepsEnabled(env));
}

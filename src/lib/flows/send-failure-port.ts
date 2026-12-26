// The optional "Failed" port of a flow's message steps (v1.3-f, FLOW_SEND_FAILURE_PATH_ENABLED).
// Pure and client-safe: the engine, validator, canvas, preview and builder all read the port here.
// The port exists once config.failure_next is a string ('' = offered, not connected yet); it is
// connected when non-empty. engine/send-failure.ts decides when a run takes it.

export const SEND_FAILURE_NODE_TYPES: ReadonlySet<string> = new Set([
  'send_message', 'send_media', 'send_buttons', 'send_list', 'send_template',
  'send_product', 'send_product_list', 'send_catalog',
  'collect_input', 'ask_media', 'ask_location', 'ask_address',
  'send_form', 'send_card', 'send_gallery',
  'send_location', 'send_sms',
]);

/** WhatsApp free-form sends whose sender does not check the 24-hour window itself (forms and catalogue messages do). */
export const WINDOW_PRECHECK_NODE_TYPES: ReadonlySet<string> = new Set([
  'send_message', 'send_media', 'send_buttons', 'send_list',
  'collect_input', 'ask_media', 'ask_location', 'ask_address',
  'send_location',
]);

/** payload.reason of the run's 'error' event when the path was taken: a completed run that carries it recovered from a failed send. */
export const SEND_FAILURE_PATH_REASON = 'send_failed_path_taken';

/** payload.reason when last_error_code could not be stored; the run continues all the same. */
export const SEND_FAILURE_VAR_REASON = 'send_failure_var_failed';

/** payload.reason of the run's 'error' event when Meta refused a template and its backup SMS (v2.3-d) stands in: the run went on. */
export const BACKUP_SMS_REASON = 'send_failed_backup_sms';

/** Run variable holding the reason code of the latest send that took the path. */
export const SEND_FAILURE_VAR = 'last_error_code';

interface PortNode { node_type: string; config: Record<string, unknown> }

/** Whether the step offers the Failed port (connected or not). */
export function hasSendFailurePort(node: PortNode): boolean {
  return SEND_FAILURE_NODE_TYPES.has(node.node_type) && typeof node.config.failure_next === 'string';
}

/** The step the Failed port leads to, or null when the port is absent or not connected. */
export function sendFailureNext(node: PortNode): string | null {
  return hasSendFailurePort(node) ? (node.config.failure_next as string) || null : null;
}

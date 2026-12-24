// v2.4-g: send collected leads to Mailchimp (the switches and fixed codes; no node imports, the browser reads this too).
// While EMAIL_TOOLS_ENABLED is anything but exactly 'true': the /api/integrations/email-tools routes answer 404 (DELETE still works),
// a finished web form queues nothing, the flow action skips with 'email_tools_off' and a queued push sends nothing.
// NEXT_PUBLIC_EMAIL_TOOLS_ENABLED (a build variable) only shows the settings card, the form section and the flow action option.

type Env = Record<string, string | undefined>;

/** On only when EMAIL_TOOLS_ENABLED is exactly 'true'. */
export function emailToolsEnabled(env: Env = process.env): boolean {
  return env.EMAIL_TOOLS_ENABLED === 'true';
}

/** The settings card, the form section and the flow action option: NEXT_PUBLIC_EMAIL_TOOLS_ENABLED, inlined at build time. */
export function emailToolsUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_EMAIL_TOOLS_ENABLED === 'true';
}

export const EMAIL_TOOL_PUSH_JOB = 'email_tools.push';
export const PUSH_MAX_ATTEMPTS = 6;
export const emailToolLaneKey = (accountId: string) => `email_tools:${accountId}`;

/** Why a push was skipped or failed (stored on the push row, shown translated in Settings). */
export const EMAIL_TOOL_PUSH_CODES = [
  'no_consent', 'no_email', 'form_changed', 'refused_by_tool', 'key_invalid', 'list_missing', 'unreachable', 'unexpected_answer',
  'not_connected', 'email_tools_off',
] as const;
export type EmailToolPushCode = (typeof EMAIL_TOOL_PUSH_CODES)[number];

/** Refusals the routes answer with. */
export const EMAIL_TOOL_ERROR_CODES = ['invalid_request', 'invalid_key', 'unreachable', 'not_connected', 'list_unknown', 'unexpected_answer'] as const;
export type EmailToolErrorCode = (typeof EMAIL_TOOL_ERROR_CODES)[number];

/** A web form field id the email tool columns accept (the column's CHECK). */
export const EMAIL_TOOL_FIELD_ID = /^[A-Za-z0-9_-]{1,64}$/;

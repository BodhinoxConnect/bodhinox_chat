// v2.3-a: the SMS switches and limits (no node imports, the browser reads this too).
// While SMS_ENABLED is anything but exactly 'true': every /api/sms route and the report address answer 404 (removing the connection still
// works) and a queued sms.send job sends nothing. NEXT_PUBLIC_SMS_ENABLED (a build variable) only shows Settings > SMS.

type Env = Record<string, string | undefined>;

export function smsEnabled(env: Env = process.env): boolean {
  return env.SMS_ENABLED === 'true';
}

/** The settings section: NEXT_PUBLIC_SMS_ENABLED, inlined at build time. */
export function smsUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SMS_ENABLED === 'true';
}

/**
 * v2.3-b: SMS in campaigns, flows and store rules (web and worker). Needs SMS_ENABLED too. Off: SMS is not offered and nothing of it is sent.
 * The stop link (/u/<code>) and recording an opt-out do not ask this switch: they always work.
 */
export function smsCampaignsEnabled(env: Env = process.env): boolean {
  return smsEnabled(env) && env.SMS_CAMPAIGNS_ENABLED === 'true';
}

/** The screens of the same: NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED, inlined at build time. */
export function smsCampaignsUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED === 'true';
}

/** v2.3-c: buyers' checkout and sign-in codes by SMS, from the shop's own connection (web). Needs SMS_ENABLED too. Off: a saved SMS template is ignored
 * and codes go on WhatsApp, as before. */
export function shopSmsCodesEnabled(env: Env = process.env): boolean {
  return smsEnabled(env) && env.SHOP_SMS_CODE_ENABLED === 'true';
}

/**
 * How many codes one shop may send by SMS. They are counted apart from the workspace's other SMS, so neither can stop the other. A day: this setting,
 * but never more than the workspace's own daily limit. An hour: a fifth of the day, at least 10, so somebody who asks for codes all the time cannot
 * use up the day at once.
 */
export function shopSmsCodeLimits(workspaceDailyLimit: number, env: Env = process.env): { day: number; hour: number } {
  const value = env.SHOP_SMS_CODE_DAILY_LIMIT?.trim() ?? '';
  const day = Math.min(/^[1-9]\d{0,5}$/.test(value) ? Number(value) : 500, workspaceDailyLimit);
  return { day, hour: Math.min(day, Math.max(10, Math.ceil(day / 5))) };
}

/** After an opt-out nobody may opt the person in again for so long. */
export const SMS_OPT_OUT_LOCK_DAYS = 90;

/** broadcasts.template_variables: the template as it was when the campaign was made. '$' cannot be part of a variable's name. */
export const SMS_TEMPLATE_KEY = '$template';

export const SMS_SEND_JOB = 'sms.send';
export const SMS_REPORT_JOB = 'sms.report';
export const SMS_SEND_ATTEMPTS = 5;
/**
 * The sms.send lane of a workspace: one SMS at a time. Promotional SMS (not a test of one) have their own: hundreds held for 10:00 would
 * otherwise go before every service SMS of the day.
 */
export const smsLaneKey = (accountId: string, category?: 'promotional') => `sms:${category === 'promotional' ? 'promo:' : ''}${accountId}`;
/** The dispatchOnce key of a test (without the workspace); Needs review reads the row's id from any key that starts with sms:. */
export const smsIntentKey = (messageId: string) => `sms:${messageId}`;

export const SMS_BODY_MAX = 2000;
export const SMS_DAILY_LIMIT_DEFAULT = 1000;
export const SMS_DAILY_LIMIT_MAX = 100_000;
/** Percent of the workspace's daily limit that campaigns may use up. The rest stays free for the SMS of flows and store rules, which are lost, not
 * delayed, once the limit is reached. */
export const SMS_CAMPAIGN_DAILY_PERCENT = 90;
export const smsCampaignDailyLimit = (dailyLimit: number) => Math.max(1, Math.floor((dailyLimit * SMS_CAMPAIGN_DAILY_PERCENT) / 100));
/** DLT switches a header or template off after 90 days without use; the screen warns from here. */
export const SMS_UNUSED_WARNING_DAYS = 75;

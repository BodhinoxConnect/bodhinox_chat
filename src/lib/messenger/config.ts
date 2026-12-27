// v2.3-f: the Facebook Messenger switch and what connecting a Page needs (no node imports, the browser may read this file too).
// While MESSENGER_ENABLED is anything but exactly 'true' nothing of Messenger is offered, connected or stored, and the plan keys messenger
// and messenger_pages are left out of the customer plan payloads. Chats that already exist stay readable and cannot be answered. There is no
// NEXT_PUBLIC twin: the browser reads the `messenger` field of GET /api/account/channels.
import { metaAppSecret } from '@/lib/instagram/config';

type Env = Record<string, string | undefined>;

/** Facebook Messenger is on only when MESSENGER_ENABLED is exactly 'true'. */
export function messengerEnabled(env: Env = process.env): boolean {
  return env.MESSENGER_ENABLED === 'true';
}

/** Answering by hand up to 7 days after the customer's last message: only with exactly 'true', once Meta has approved Human Agent. */
export function messengerHumanAgentEnabled(env: Env = process.env): boolean {
  return messengerEnabled(env) && env.MESSENGER_HUMAN_AGENT_ENABLED === 'true';
}

/**
 * v2.3-g: flows, the AI and the away message answer Messenger chats only when MESSENGER_AUTOMATION_ENABLED is exactly 'true' (and
 * Messenger itself is on). Off: no Messenger flow can be made, edited or set live, and nothing answers there by itself. No NEXT_PUBLIC
 * twin: the browser reads `messenger.automation` of GET /api/account/channels.
 */
export function messengerAutomationEnabled(env: Env = process.env): boolean {
  return messengerEnabled(env) && env.MESSENGER_AUTOMATION_ENABLED === 'true';
}

export { MESSENGER_LIMITS } from './limits';

export interface MessengerConfig {
  /** META_APP_ID: the login, the Page webhook and lead forms are all of this Meta app. */
  appId: string;
  appSecret: string;
  /** MESSENGER_LOGIN_CONFIG_ID: the Facebook Login for Business configuration that shares Pages. */
  configId: string;
  redirectUri: string;
}

/**
 * Null unless the switch is on and the Meta app, its secret, the login configuration, APP_URL and the Page webhook's
 * verify token are set (without the webhook a connected Page would stay silent). Every /api/messenger route answers 404 then.
 */
export function messengerConfig(env: Env = process.env): MessengerConfig | null {
  if (!messengerEnabled(env) || !env.META_PAGE_WEBHOOK_VERIFY_TOKEN?.trim()) return null;
  const appId = env.META_APP_ID?.trim() ?? '', configId = env.MESSENGER_LOGIN_CONFIG_ID?.trim() ?? '';
  const appSecret = metaAppSecret(env), appUrl = env.APP_URL?.trim().replace(/\/+$/, '') ?? '';
  if (!/^\d{1,32}$/.test(appId) || !/^\d{1,32}$/.test(configId) || !appSecret || !/^https?:\/\//.test(appUrl)) return null;
  return { appId, appSecret, configId, redirectUri: `${appUrl}/api/messenger/callback` };
}

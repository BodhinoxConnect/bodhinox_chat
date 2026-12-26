// An invite sent by email (A03, 202). INVITE_EMAIL_ENABLED (web, off unless exactly "true") has its own switch because the email
// goes to an address outside the workspace. Sent directly after the invite is saved, never through the job queue: the queue
// would store the secret link. A failure never touches the invite. Neither the address nor the link is logged.

import { workspaceTimezone } from '@/lib/analytics/range';
import { appOrigin } from '@/lib/auth/csrf';
import { sendAuthEmail } from '@/lib/auth/email';
import { inviteEmail } from '@/lib/auth/email-content';
import { inviteUrl } from '@/lib/auth/invitations';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { workspaceEmailLocale } from '@/lib/i18n/email-locale';
import { manualReplyBlock } from '@/lib/platform/lifecycle';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export function inviteEmailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INVITE_EMAIL_ENABLED === 'true';
}

// One plain address: no list, no display name, no quotes, nothing a mail server could read as a second recipient.
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

/** The address to send to, or null when it is not exactly one valid address. */
export function parseInviteAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  const address = value.trim();
  return address.length <= 254 && ADDRESS.test(address) ? address : null;
}

/** What the list shows for an invite without a label: enough to know it by, not the address ("a•••@example.com"). */
export const shortInviteAddress = (address: string): string => `${address[0]}•••${address.slice(address.lastIndexOf('@'))}`;

/** The app's own address from its configuration, never the request's; null when there is none. */
function configuredOrigin(): string | null {
  try { return appOrigin(); } catch { return null; }
}

/** Whether this workspace can send invites by email now. The demo workspace and one with blocked replies send nothing. */
export async function inviteEmailAvailable(tenant: TenantContext): Promise<boolean> {
  if (!inviteEmailEnabled() || !process.env.SMTP_URL || !process.env.AUTH_EMAIL_FROM || !configuredOrigin()) return false;
  return (await manualReplyBlock(tenant)) === null;
}

/**
 * A workspace name as plain text for a stranger's mailbox: one line, no invisible or direction characters, at most 80
 * characters, and nothing a mail app turns into a link ("evil.com" reads "evil. com").
 */
export function plainWorkspaceName(name: string): string {
  const line = name.normalize('NFC').replace(/[^\P{C}\u200c\u200d]|[\u2028\u2029]/gu, ' ')
    .replace(/:\/\/+/g, ' ').replace(/([.\u2024\u3002\uff0e\uff61])(?=[^\s\d])/g, '$1 ').replace(/([@\uff20])(?=\S)/g, '$1 ').replace(/\s+/g, ' ').trim();
  return [...line].slice(0, 80).join('').trim() || 'Bodhinox Connect';
}

export type InviteEmailResult = { sent: true } | { sent: false; code: 'unavailable' | 'limit' | 'failed' };

/** Sends one saved invite. Never throws: the invite is valid whatever happens here. */
export async function sendInviteEmail(tenant: TenantContext, invite: { to: string; token: string; role: string; expiresAt: Date }): Promise<InviteEmailResult> {
  try {
    const origin = configuredOrigin();
    if (!origin || !(await inviteEmailAvailable(tenant))) return { sent: false, code: 'unavailable' };
    // Counted in the database, one atomic step each, so two requests or two web servers never share a place.
    for (const [span, budget] of [['hour', RATE_LIMITS.inviteEmailHour], ['day', RATE_LIMITS.inviteEmailDay]] as const)
      if (!(await checkRateLimit(`invite-email:${span}:${tenant.accountId}`, budget)).success) return { sent: false, code: 'limit' };
    // One mailbox, from all workspaces together. Last, so a workspace over its own limit uses up nobody's. Only a hash is stored.
    if (!(await checkRateLimit(`invite-email:to:${invite.to.toLowerCase()}`, RATE_LIMITS.inviteEmailRecipient)).success) return { sent: false, code: 'limit' };
    const { name, locale, timeZone } = await withTenant(tenant, async (tx) => ({
      name: (await tx.$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${tenant.accountId}::uuid`)[0].name,
      locale: await workspaceEmailLocale(tx, tenant.accountId),
      timeZone: await workspaceTimezone(tx, tenant.accountId),
    }));
    await sendAuthEmail({
      from: process.env.AUTH_EMAIL_FROM,
      to: { name: '', address: invite.to },
      ...inviteEmail({ workspace: plainWorkspaceName(name), role: invite.role, link: inviteUrl(invite.token, origin), expiresAt: invite.expiresAt, timeZone }, locale),
    });
    return { sent: true };
  } catch (error) {
    // The kind only: a mail server's message can repeat the address.
    console.error('[invite email] not sent', { error: error instanceof Error ? error.name : 'unknown' });
    return { sent: false, code: 'failed' };
  }
}

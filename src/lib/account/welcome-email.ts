// "Your Bodhinox Connect workspace is ready": sent once when a workspace becomes usable, by email
// sign-up (at verification), Google sign-up and "Create workspace". Best effort through the auth
// mail helper: skipped while SMTP is not configured, and a failure never fails the caller. Neither
// the recipient nor the content is logged (sendAuthEmail logs only a provider error code).

import { getAuthPrisma } from '@/lib/db/prisma';
import { sendAuthEmail } from '@/lib/auth/email';
import { workspaceReadyEmail } from '@/lib/auth/email-content';
import { appOrigin } from '@/lib/auth/csrf';
import { userEmailLocale } from '@/lib/auth/user-email-locale';

export async function sendWorkspaceWelcome(userId: string, accountId: string): Promise<void> {
  if (!process.env.SMTP_URL || !process.env.AUTH_EMAIL_FROM) return;
  try {
    const rows = await getAuthPrisma().$queryRaw<{ email: string; name: string; slug: string }[]>`
      SELECT u.email, a.name, a.slug FROM accounts a JOIN auth_users u ON u.id=${userId}::uuid
      WHERE a.id=${accountId}::uuid AND a.slug IS NOT NULL AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL`;
    const row = rows[0];
    if (!row) return;
    const link = new URL(`/w/${row.slug}`, appOrigin()).toString();
    await sendAuthEmail({
      from: process.env.AUTH_EMAIL_FROM,
      to: row.email,
      ...workspaceReadyEmail(row.name, link, await userEmailLocale(userId, accountId)),
    });
  } catch {
    console.error('Workspace welcome email not sent');
  }
}

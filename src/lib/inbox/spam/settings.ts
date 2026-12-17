// spam-a: the workspace's automatic spam rules (workspace_spam_settings). No row means every rule is off.
// The blocked words are shown to admins only and never logged or written to the audit log.
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { normalizeBlockedWords } from '@/lib/moderation/text-match';

export interface SpamSettings {
  detect_links: boolean;
  detect_repeats: boolean;
  blocked_words: string[];
}

export async function readSpamSettings(tx: TenantTransaction, accountId: string): Promise<SpamSettings> {
  const [row] = await tx.$queryRaw<SpamSettings[]>`SELECT detect_links,detect_repeats,blocked_words
    FROM workspace_spam_settings WHERE account_id=${accountId}::uuid`;
  return row ?? { detect_links: false, detect_repeats: false, blocked_words: [] };
}

/** The PUT body, or null when it is not valid (a missing field, a word of 1 or over 40 characters, over 100 words). */
export function parseSpamSettingsInput(body: unknown): SpamSettings | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { detect_links, detect_repeats, blocked_words } = body as Record<string, unknown>;
  const words = normalizeBlockedWords(blocked_words);
  if (typeof detect_links !== 'boolean' || typeof detect_repeats !== 'boolean' || !words) return null;
  return { detect_links, detect_repeats, blocked_words: words };
}

export async function saveSpamSettings(tx: TenantTransaction, ctx: TenantContext, input: SpamSettings): Promise<SpamSettings> {
  await tx.$executeRaw`INSERT INTO workspace_spam_settings(account_id,detect_links,detect_repeats,blocked_words,updated_by)
    VALUES(${ctx.accountId}::uuid,${input.detect_links},${input.detect_repeats},${input.blocked_words}::text[],${ctx.userId ?? null}::uuid)
    ON CONFLICT(account_id) DO UPDATE SET detect_links=EXCLUDED.detect_links,detect_repeats=EXCLUDED.detect_repeats,
      blocked_words=EXCLUDED.blocked_words,updated_by=EXCLUDED.updated_by,updated_at=now()`;
  const metadata = JSON.stringify({ detect_links: input.detect_links, detect_repeats: input.detect_repeats,
    blocked_words_count: input.blocked_words.length });
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,'spam.settings_updated',${ctx.accountId},${metadata}::jsonb)`;
  return input;
}

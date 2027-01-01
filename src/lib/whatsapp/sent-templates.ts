/**
 * The templates behind messages already sent (v3.1-d). The browser's own reads leave out templates that are archived, being
 * deleted or limited to other teams; a chat or a campaign that already used one still has to draw its header, footer and
 * buttons. A hidden template is returned only when a message or a campaign this member can see used it.
 */
import { Prisma } from '@prisma/client';
import { campaignIdUsableSql } from '@/lib/analytics/usable-channels';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { conversationIdVisibleSql, messageNotHiddenSql, visibilityRestricted } from '@/lib/inbox/inbox-scope';
import type { MessageTemplate } from '@/types';
import { templateOrganiseEnabled } from './template-organise-flag';
import { templateVisibleSql } from './template-visibility';

/** The most template names one request asks for. */
export const MAX_SENT_NAMES = 100;

export type SentIn = { conversation: string } | { broadcast: string };
/** What a preview draws; nothing about review, numbers or who made it. */
export type SentTemplate = Pick<MessageTemplate, 'id' | 'name' | 'language' | 'category' | 'template_kind' | 'header_type' | 'header_content'
  | 'header_media_url' | 'body_text' | 'footer_text' | 'buttons' | 'cards' | 'auth_options' | 'lto' | 'sample_values'>;

/** Every language of the named templates that the member may see here. Unknown and unreachable names are left out. */
export async function readSentTemplates(ctx: TenantContext, where: SentIn, names: readonly string[]): Promise<SentTemplate[]> {
  // Switch off: nothing is hidden, so every name is answered, as the browser's own read did.
  const listed = templateOrganiseEnabled() ? templateVisibleSql('t', visibilityRestricted(ctx.role)) : 'TRUE';
  const used = 'conversation' in where
    ? Prisma.sql`EXISTS (SELECT 1 FROM messages m WHERE m.account_id = t.account_id AND m.conversation_id = ${where.conversation}::uuid
        AND m.content_type = 'template' AND m.template_name = t.name AND ${Prisma.raw(hideMessagesEnabled() ? messageNotHiddenSql('m') : 'TRUE')}
        AND ${Prisma.raw(conversationIdVisibleSql('m.conversation_id'))})`
    : Prisma.sql`EXISTS (SELECT 1 FROM broadcasts b LEFT JOIN broadcast_variants v ON v.account_id = b.account_id AND v.broadcast_id = b.id
        WHERE b.account_id = t.account_id AND b.id = ${where.broadcast}::uuid AND (b.template_name = t.name OR v.template_name = t.name)
          AND ${campaignIdUsableSql(ctx.accountId, Prisma.sql`b.id`)})`;
  return withTenant(ctx, (tx) => tx.$queryRaw<SentTemplate[]>(Prisma.sql`
    SELECT t.id::text AS id, t.name, t.language, t.category, t.template_kind, t.header_type, t.header_content, t.header_media_url,
      t.body_text, t.footer_text, t.buttons, t.cards, t.auth_options, t.lto, t.sample_values
    FROM message_templates t
    WHERE t.account_id = ${ctx.accountId}::uuid AND t.name = ANY(${[...names]}::text[]) AND ((${Prisma.raw(listed)}) OR ${used})
    ORDER BY t.name, t.language, t.id`));
}

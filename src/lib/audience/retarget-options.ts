// What the segment builder offers for the v3.1-b retargeting conditions: the workspace's forms with their choice
// questions, and the reply-button labels of one campaign. Workspace settings only, never a customer's text.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { normaliseFormDefinition } from '@/lib/whatsapp/forms/definition';
import { formInputFields } from '@/lib/whatsapp/forms/flow-json';
import { FORM_CHOICE_FIELD_TYPES } from '@/lib/whatsapp/forms/types';
import { AudienceNotFoundError } from './filter';
import { BUTTON_LABEL_MAX } from './outcomes';

const MAX_FORMS = 200;
const MAX_BUTTONS = 20;

export interface ChoiceForm {
  id: string;
  name: string;
  questions: { id: string; label: string; options: { id: string; title: string }[] }[];
}

/** The newest forms that have at least one dropdown, radio or checkbox question. The app's own system forms are left out. */
export function choiceForms(ctx: TenantContext): Promise<ChoiceForm[]> {
  return withTenant(ctx, async (tx) => {
    const forms = await tx.$queryRaw<{ id: string; name: string; definition: unknown }[]>`
      SELECT id::text, name, definition FROM whatsapp_forms WHERE account_id=${ctx.accountId}::uuid AND system_kind IS NULL
      ORDER BY created_at DESC, id LIMIT ${MAX_FORMS}`;
    return forms.map(({ id, name, definition }) => ({
      id, name,
      questions: formInputFields(normaliseFormDefinition(definition))
        .filter((field) => FORM_CHOICE_FIELD_TYPES.includes(field.type) && field.options?.length)
        .map((field) => ({ id: field.id, label: field.label, options: field.options!.map(({ id: optionId, title }) => ({ id: optionId, title })) })),
    })).filter((form) => form.questions.length > 0);
  });
}

/**
 * The reply-button labels of a campaign's template and of its A/B versions; when the template has none any more
 * (deleted, or a carousel), the labels people already tapped.
 */
export function campaignButtons(ctx: TenantContext, broadcastId: string): Promise<string[]> {
  return withTenant(ctx, async (tx) => {
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts WHERE account_id=${ctx.accountId}::uuid AND id=${broadcastId}::uuid`;
    if (!found.length) throw new AudienceNotFoundError('Campaign is unavailable in this workspace');
    const labels = await tx.$queryRaw<{ label: string }[]>(Prisma.sql`
      SELECT DISTINCT btrim(b.value->>'text') AS label
      FROM (SELECT template_name, template_language FROM broadcasts WHERE account_id=${ctx.accountId}::uuid AND id=${broadcastId}::uuid
        UNION SELECT template_name, template_language FROM broadcast_variants WHERE account_id=${ctx.accountId}::uuid AND broadcast_id=${broadcastId}::uuid) used
      JOIN message_templates t ON t.account_id=${ctx.accountId}::uuid AND t.name=used.template_name AND t.language=used.template_language
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.buttons)='array' THEN t.buttons ELSE '[]'::jsonb END) b(value)
      WHERE b.value->>'type'='QUICK_REPLY' AND length(btrim(b.value->>'text')) BETWEEN 1 AND ${BUTTON_LABEL_MAX}
      ORDER BY label LIMIT ${MAX_BUTTONS}`);
    if (labels.length) return labels.map((row) => row.label);
    // The same join as the campaign_button condition (filter.ts). Without a reply id the text is the customer's own (an address), not a label.
    const tapped = await tx.$queryRaw<{ label: string }[]>`
      SELECT DISTINCT m.content_text AS label FROM broadcast_recipients r
      JOIN messages p ON p.account_id=r.account_id AND p.message_id=r.whatsapp_message_id
      JOIN messages m ON m.account_id=p.account_id AND m.reply_to_message_id=p.id
      WHERE r.account_id=${ctx.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.whatsapp_message_id IS NOT NULL
        AND m.reply_to_message_id IS NOT NULL AND m.sender_type='customer' AND m.content_type='interactive'
        AND m.interactive_reply_id IS NOT NULL
        AND length(btrim(m.content_text)) BETWEEN 1 AND ${BUTTON_LABEL_MAX}
      ORDER BY label LIMIT ${MAX_BUTTONS}`;
    return tapped.map((row) => row.label);
  });
}

// V1.2 website chat (v1.2-w5): stores what a visitor gave in the pre-chat form (POST details). Server
// only, worker client, one transaction; nothing is logged.
//
// Everything typed is unverified. It only ever fills empty fields of the visitor's own contact: it
// never overwrites a value, never looks up or merges into another contact, and a phone number that
// another contact already has stays on the visit (typed_phone) for staff to link by hand. Custom
// fields are written only for questions in the widget's form, as stored now, in this workspace.
// Consent and the WhatsApp offers opt-in are recorded on the visit for an exact `true` only;
// contacts.opted_in_at is never touched (the number is not verified).
import type { RateLimitResult } from '@/lib/rate-limit';
import {
  ensureVisitorContact, findVisitor, recheckWidget, WebchatPublicError, WebchatRateLimited, writeInWorkspace, type WidgetRef,
} from './ingest';
import { parseDetails, parsePrechatForm } from './prechat';

export interface SubmitDetailsInput extends WidgetRef {
  tokenHash: string;
  body: Record<string, unknown>;
  /** Per-visitor and per-widget limits, run once the token matched a visitor and before any write. */
  limit?: () => Promise<RateLimitResult | null>;
}

export async function submitDetails(input: SubmitDetailsInput): Promise<void> {
  await writeInWorkspace(input.accountId, async (tx) => {
    const { ownerUserId, prechatForm } = await recheckWidget(tx, input);
    const form = parsePrechatForm(prechatForm);
    if (form.mode === 'off') throw new WebchatPublicError('invalid');
    // contacts.user_id: the workspace owner (historical audit identity).
    await tx.$queryRaw`SELECT set_config('app.user_id', ${ownerUserId}, true)`;
    const visitor = await findVisitor(tx, input, input.tokenHash, true);
    if (!visitor) throw new WebchatPublicError('unauthorized');
    const limited = input.limit ? await input.limit() : null;
    if (limited) throw new WebchatRateLimited(limited);
    const parsed = parseDetails(input.body, form);
    if (!parsed.ok) throw new WebchatPublicError(parsed.code);
    const { name, email, phone, answers, consentVersion, whatsappOptIn } = parsed.details;
    const lead = Boolean(name || email || phone || answers.length);

    // Consent alone needs no contact: the first message creates it, and an unused visit is swept.
    if (lead) {
      const { contactId } = await ensureVisitorContact(tx, input, visitor, ownerUserId);
      if (name || email)
        await tx.$executeRaw`UPDATE contacts SET name=COALESCE(NULLIF(name,''),${name}::text), email=COALESCE(NULLIF(email,''),${email}::text),
            updated_at=now()
          WHERE account_id=${input.accountId}::uuid AND id=${contactId}::uuid
            AND ((${name}::text IS NOT NULL AND COALESCE(name,'')='') OR (${email}::text IS NOT NULL AND COALESCE(email,'')=''))`;
      // Only onto a contact without a number, and only a number no contact here has.
      if (phone)
        await tx.$executeRaw`UPDATE contacts c SET phone=${`+${phone}`}, updated_at=now()
          WHERE c.account_id=${input.accountId}::uuid AND c.id=${contactId}::uuid AND COALESCE(c.phone,'')=''
            AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.account_id=${input.accountId}::uuid AND o.id<>c.id AND o.phone_normalized=${phone})`;
      for (const answer of answers)
        await tx.$executeRaw`INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value)
          SELECT ${input.accountId}::uuid,${contactId}::uuid,f.id,${answer.value} FROM custom_fields f
            WHERE f.account_id=${input.accountId}::uuid AND f.id=${answer.fieldId}::uuid AND COALESCE(f.field_type,'text')='text'
          ON CONFLICT (contact_id,custom_field_id) DO UPDATE SET value=EXCLUDED.value
            WHERE contact_custom_values.value IS NULL OR contact_custom_values.value=''`;
    }

    await tx.$executeRaw`UPDATE web_chat_sessions SET
        became_lead = became_lead OR ${lead}::boolean,
        lead_at = CASE WHEN ${lead}::boolean THEN COALESCE(lead_at, now()) ELSE lead_at END,
        consent_at = CASE WHEN ${consentVersion}::text IS NULL THEN consent_at ELSE now() END,
        consent_version = COALESCE(${consentVersion}::text, consent_version),
        whatsapp_opt_in_at = CASE WHEN ${whatsappOptIn}::boolean THEN now() ELSE whatsapp_opt_in_at END,
        typed_phone = COALESCE(${phone}::text, typed_phone),
        last_seen_at = now()
      WHERE account_id=${input.accountId}::uuid AND id=(
        SELECT id FROM web_chat_sessions WHERE account_id=${input.accountId}::uuid AND web_visitor_id=${visitor.id}::uuid
          ORDER BY started_at DESC LIMIT 1)`;
  });
}

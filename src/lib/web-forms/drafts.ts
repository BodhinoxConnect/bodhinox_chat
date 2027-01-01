// v2.4-f: web forms, the public side. Anonymous visitors: worker client, owner role, under withTenant (FORCE RLS),
// with the suspension check first (a suspended workspace reads as a plain 404).
//
// A draft is reached in one of two ways:
//   - token: an anonymous visitor's 32-byte token (only sha256 is stored); missing, finished or expired = start again.
//     Anonymous answers stay on the draft: they never create or update a contact and never grant opt-in.
//   - ref:   a signed personal link a flow button sent inside a conversation (ref.ts). It names the contact and that
//     conversation; the contact has one open draft per form. Only such a draft can get the one finish reminder,
//     queued with the draft in the same transaction, and only the contact's first draft of that form: once a draft
//     was finished or had a reminder, a new one gets none. Finishing it queues a web_forms.save_to job in the same
//     transaction, which fills the contact's empty save_to fields (retried by the queue, idempotent). The link may have
//     been forwarded, so a value the contact already has is never replaced: the draft's conflict_fields names the form
//     fields whose answer differs, for staff only. The visitor's answer is the same either way.
// Finishing any draft also tells the owners and admins, in that same transaction (notice.ts). It records no form.submitted
// event: rules, flows and webhooks that wait for a WhatsApp form must not start, or message anyone, because of a web form.
// Logs carry ids and codes only: never the key, token, ref or answers.
import { createAdminClient } from '@/lib/data/admin';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { guarded } from '@/lib/whatsapp/forms/alerts';
import { normaliseFormDefinition } from '@/lib/whatsapp/forms/definition';
import { formInputFields } from '@/lib/whatsapp/forms/flow-json';
import { fillFormSaveTo, type FormAnswers } from '@/lib/whatsapp/forms/responses';
import type { FormDefinition } from '@/lib/whatsapp/forms/types';
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { queueEmailToolPushTx } from '@/lib/integrations/email-tools/queue';
import { offeredFile } from './after-file';
import type { AfterFinish } from './after-submit';
import { validateAllAnswers, validateStepAnswers, type AnswerError } from './answers';
import {
  DRAFT_TTL_MS, MAX_ANSWERS_BYTES, NEW_DRAFTS_PER_FORM_PER_DAY, PUBLIC_KEY, WEB_FORM_REMINDER_JOB, WEB_FORM_SAVE_TO_JOB, webFormReminderKey,
  webFormSaveToKey, webFormsEnabled,
} from './config';
import { notifyWebFormFilledTx } from './notice';
import { DRAFT_TOKEN, draftToken, draftTokenHash, signFormFile, verifyFormRef } from './ref';

export class PublicFormError extends Error {
  constructor(readonly code: string, readonly status: number, readonly errors?: AnswerError[]) {
    super(code);
    this.name = 'PublicFormError';
  }
}

export interface LiveFormRef { accountId: string; formId: string }
export interface LiveForm extends LiveFormRef {
  name: string;
  definition: FormDefinition;
  reminderEnabled: boolean;
  reminderAfterMinutes: number;
  /** v2.4-g: the 'email' and 'opt_in' fields whose answers go to Mailchimp (both or nothing is sent). */
  emailToolEmailField: string | null;
  emailToolConsentField: string | null;
  /** Backlog 189: where a finished visitor goes, or the library file they may download (at most one). Only the finish answer tells them. */
  publicKey: string;
  afterUrl: string | null;
  afterMediaId: string | null;
}

/** Tenant work for an anonymous caller: worker client, owner role, and the suspension check first. */
export function inPublicFormTenant<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await requireSendingAllowed(tx, accountId);
    return work(tx);
  }, getWorkerPrisma());
}

/** A live form by its public key (SECURITY DEFINER lookup), or null. */
export async function resolveLiveForm(key: string): Promise<LiveFormRef | null> {
  if (typeof key !== 'string' || !PUBLIC_KEY.test(key)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string; form_id: string }[]>`
    SELECT account_id::text, form_id::text FROM resolve_web_form(${key})`;
  return hit ? { accountId: hit.account_id, formId: hit.form_id } : null;
}

/** The live form inside the tenant transaction (status checked again), or null. */
export async function loadLiveForm(tx: TenantTransaction, ref: LiveFormRef): Promise<LiveForm | null> {
  const [row] = await tx.$queryRaw<{ name: string; definition: unknown; reminder_enabled: boolean; reminder_after_minutes: number;
    email_tool_email_field: string | null; email_tool_consent_field: string | null;
    public_key: string; after_submit_url: string | null; after_submit_media_id: string | null }[]>`
    SELECT name, definition, reminder_enabled, reminder_after_minutes, email_tool_email_field, email_tool_consent_field,
      public_key, after_submit_url, after_submit_media_id::text AS after_submit_media_id FROM web_forms
    WHERE account_id=${ref.accountId}::uuid AND id=${ref.formId}::uuid AND status='live'`;
  if (!row) return null;
  return {
    ...ref, name: row.name, definition: normaliseFormDefinition(row.definition),
    reminderEnabled: row.reminder_enabled, reminderAfterMinutes: row.reminder_after_minutes,
    emailToolEmailField: row.email_tool_email_field, emailToolConsentField: row.email_tool_consent_field,
    publicKey: row.public_key, afterUrl: row.after_submit_url, afterMediaId: row.after_submit_media_id,
  };
}

export interface DraftCredential { token?: unknown; ref?: unknown }
/** `linked` is true when a valid personal link opened the draft; otherwise `token` is the credential to use from now on. */
export interface OpenedDraft { token?: string; linked: boolean; step: number; answers: FormAnswers; finished: false; created: boolean }

interface DraftRow { id: string; step: number; answers: FormAnswers; status: 'open' | 'finished'; expires_at: Date; contact_id: string | null }

const expired = (row: { expires_at: Date }, now: Date) => new Date(row.expires_at).getTime() <= now.getTime();

/** The linked contact a valid ref names, when the contact and its conversation are this workspace's. */
async function linkedContact(tx: TenantTransaction, form: LiveForm, ref: unknown, now: Date) {
  const hit = ref === undefined || ref === null ? null : verifyFormRef(ref, form.formId, now);
  if (!hit) return null;
  const [ok] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=${form.accountId}::uuid AND v.id=${hit.conversationId}::uuid
      AND v.contact_id=${hit.contactId}::uuid) AS ok`;
  return ok?.ok ? hit : null;
}

async function underDailyCap(tx: TenantTransaction, form: LiveForm, now: Date): Promise<void> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM web_form_drafts
    WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid AND contact_id IS NULL
      AND created_at > ${now}::timestamptz - interval '1 day'`;
  if ((row?.n ?? 0) >= NEW_DRAFTS_PER_FORM_PER_DAY) throw new PublicFormError('too_many', 429);
}

/** Queue the one reminder with the draft, in the same transaction. */
async function queueReminderTx(tx: TenantTransaction, form: LiveForm, draftId: string, now: Date): Promise<void> {
  const runAt = new Date(now.getTime() + form.reminderAfterMinutes * 60_000);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${WEB_FORM_REMINDER_JOB},${form.accountId}::uuid,${JSON.stringify({ draftId })}::jsonb,${webFormReminderKey(draftId)},${runAt})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Open (or resume) a draft. A valid ref resumes the contact's open draft or starts one; a token resumes its draft
 * (null when it is gone, finished or expired: the client starts again); neither starts an anonymous draft and returns
 * its token once. `beforeAnonymous` runs before an anonymous draft is made (the durable per-IP limit).
 */
export async function openDraft(tx: TenantTransaction, form: LiveForm, credential: DraftCredential,
  options: { now?: Date; beforeAnonymous?: () => Promise<void> } = {}): Promise<OpenedDraft | null> {
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + DRAFT_TTL_MS);
  const linked = await linkedContact(tx, form, credential.ref, now);
  if (linked) {
    const find = () => tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND contact_id=${linked.contactId}::uuid AND status='open' FOR UPDATE`;
    const [existing] = await find();
    if (existing && expired(existing, now)) {
      // Start again on the same row, so its reminder history stays (one reminder per contact and form).
      await tx.$executeRaw`UPDATE web_form_drafts SET step=0, answers='{}'::jsonb, expires_at=${expiresAt},
        conversation_id=${linked.conversationId}::uuid WHERE account_id=${form.accountId}::uuid AND id=${existing.id}::uuid`;
      return { linked: true, step: 0, answers: {}, finished: false, created: false };
    }
    if (existing) {
      // The newest link's conversation is the one a reminder may use.
      await tx.$executeRaw`UPDATE web_form_drafts SET conversation_id=${linked.conversationId}::uuid
        WHERE account_id=${form.accountId}::uuid AND id=${existing.id}::uuid AND conversation_id IS DISTINCT FROM ${linked.conversationId}::uuid`;
      return { linked: true, step: existing.step, answers: existing.answers, finished: false, created: false };
    }
    // No per-form daily cap here: a signed personal link is bounded by its signature and one open draft per contact.
    // A contact who already finished this form, or already had its reminder, gets no new one.
    const [history] = await tx.$queryRaw<{ seen: boolean }[]>`SELECT EXISTS (SELECT 1 FROM web_form_drafts
      WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid AND contact_id=${linked.contactId}::uuid
        AND (status='finished' OR reminder_status IS NOT NULL)) AS seen`;
    const reminder = form.reminderEnabled && webFormsEnabled() && !history?.seen;
    const [inserted] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO web_form_drafts(account_id, form_id, contact_id, conversation_id, expires_at, reminder_status)
      VALUES(${form.accountId}::uuid, ${form.formId}::uuid, ${linked.contactId}::uuid, ${linked.conversationId}::uuid, ${expiresAt},
        ${reminder ? 'queued' : null})
      ON CONFLICT (account_id, form_id, contact_id) WHERE status='open' AND contact_id IS NOT NULL DO NOTHING
      RETURNING id::text AS id`;
    if (!inserted) {
      // Opened at the same moment elsewhere: that draft is the one.
      const [other] = await find();
      if (!other) throw new PublicFormError('conflict', 409);
      return { linked: true, step: other.step, answers: other.answers, finished: false, created: false };
    }
    if (reminder) await queueReminderTx(tx, form, inserted.id, now);
    return { linked: true, step: 0, answers: {}, finished: false, created: true };
  }

  if (typeof credential.token === 'string') {
    if (!DRAFT_TOKEN.test(credential.token)) return null;
    const [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND token_hash=${draftTokenHash(credential.token)}`;
    if (!row || row.status !== 'open' || expired(row, now)) return null;
    return { linked: false, step: row.step, answers: row.answers, finished: false, created: false };
  }

  await options.beforeAnonymous?.();
  await underDailyCap(tx, form, now);
  const token = draftToken();
  await tx.$executeRaw`INSERT INTO web_form_drafts(account_id, form_id, token_hash, expires_at)
    VALUES(${form.accountId}::uuid, ${form.formId}::uuid, ${draftTokenHash(token)}, ${expiresAt})`;
  return { token, linked: false, step: 0, answers: {}, finished: false, created: true };
}

/** `after` only with the finish, and only when the form does more than show its message. */
export interface SavedStep { step: number; finished: boolean; after?: AfterFinish }

/** What the finish answer gives beside the message; a file that left the library is nothing. */
async function afterFinish(tx: TenantTransaction, form: LiveForm, now: Date): Promise<AfterFinish | null> {
  if (form.afterUrl) return { type: 'url', url: form.afterUrl };
  const file = await offeredFile(tx, form.accountId, form.afterMediaId);
  return file && form.afterMediaId
    ? { type: 'file', name: file.filename, url: `/api/public/forms/${form.publicKey}/file?t=${signFormFile(form.formId, form.afterMediaId, now)}` } : null;
}

/**
 * Save one screen's answers (0-based `screenIndex`). A screen after the furthest reached cannot be saved; `finish`
 * on the last screen checks every answer again and closes the draft. 410 draft_gone, 409 finished, 400 invalid.
 */
export async function saveStep(tx: TenantTransaction, form: LiveForm, credential: DraftCredential, screenIndex: unknown,
  raw: unknown, finish: boolean, now = new Date()): Promise<SavedStep> {
  let row: DraftRow | undefined;
  const linked = await linkedContact(tx, form, credential.ref, now);
  if (linked) {
    // The contact's open draft of this form (as openDraft picks it); with none, the newest finished one answers 409,
    // not 410. A finished draft moved here by a contact merge never hides the open one.
    [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND contact_id=${linked.contactId}::uuid ORDER BY (status='open') DESC, created_at DESC, id DESC LIMIT 1 FOR UPDATE`;
  } else if (typeof credential.token === 'string' && DRAFT_TOKEN.test(credential.token)) {
    [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND token_hash=${draftTokenHash(credential.token)} FOR UPDATE`;
  }
  if (!row) throw new PublicFormError('draft_gone', 410);
  if (row.status === 'finished') throw new PublicFormError('finished', 409);
  if (expired(row, now)) throw new PublicFormError('draft_gone', 410);

  const screens = form.definition.screens;
  if (typeof screenIndex !== 'number' || !Number.isInteger(screenIndex) || screenIndex < 0 || screenIndex >= screens.length
    || screenIndex > row.step) {
    throw new PublicFormError('invalid', 400, [{ field: '', code: 'screen' }]);
  }
  const checked = validateStepAnswers(form.definition, screenIndex, raw);
  if (!checked.ok) throw new PublicFormError('invalid', 400, checked.errors);
  const answers: FormAnswers = { ...(row.answers ?? {}) };
  for (const field of screens[screenIndex].fields) delete answers[field.id];
  Object.assign(answers, checked.answers);
  if (Buffer.byteLength(JSON.stringify(answers)) > MAX_ANSWERS_BYTES) throw new PublicFormError('too_large', 413);
  const step = Math.min(Math.max(row.step, screenIndex + 1), 10);

  if (finish) {
    if (screenIndex !== screens.length - 1) throw new PublicFormError('invalid', 400, [{ field: '', code: 'screen' }]);
    const all = validateAllAnswers(form.definition, answers);
    if (!all.ok) throw new PublicFormError('invalid', 400, all.errors);
    await tx.$executeRaw`UPDATE web_form_drafts SET answers=${JSON.stringify(all.answers)}::jsonb, step=${step}, status='finished',
      finished_at=${now}, expires_at=${new Date(now.getTime() + DRAFT_TTL_MS)}
      WHERE account_id=${form.accountId}::uuid AND id=${row.id}::uuid`;
    const { id: draftId } = row;
    await guarded(tx, form.accountId, async () => {
      await notifyWebFormFilledTx(tx, form.accountId, { formId: form.formId, formName: form.name, draftId, answers: all.answers });
    });
    // The contact fields are written by a queued job, committed with the finish (never lost after the 200).
    if (row.contact_id) {
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
        VALUES(${WEB_FORM_SAVE_TO_JOB},${form.accountId}::uuid,${JSON.stringify({ draftId: row.id })}::jsonb,${webFormSaveToKey(row.id)})
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
    // v2.4-g: the lead goes to Mailchimp only with the visitor's own consent answer; queued with the finish, checked again by the job.
    if (emailToolsEnabled() && form.emailToolEmailField && form.emailToolConsentField && all.answers[form.emailToolConsentField] === true) {
      await queueEmailToolPushTx(tx, { accountId: form.accountId, source: 'web_form', subjectId: row.id, dedupeKey: `etp:wf:${row.id}` });
    }
    const after = await afterFinish(tx, form, now);
    return { step, finished: true, ...(after && { after }) };
  }
  await tx.$executeRaw`UPDATE web_form_drafts SET answers=${JSON.stringify(answers)}::jsonb, step=${step},
    expires_at=${new Date(now.getTime() + DRAFT_TTL_MS)}
    WHERE account_id=${form.accountId}::uuid AND id=${row.id}::uuid`;
  return { step, finished: false };
}

/** Digits without leading zeros, so 0987..., 987... and +91987... of one number compare as equal by their endings. */
const phoneDigits = (value: unknown) => String(value ?? '').replace(/\D/g, '').replace(/^0+/, '');

/** 'phone' answers that are not the contact's own number. A form never writes the phone, so these are only flagged. */
function differentPhones(definition: FormDefinition, answers: FormAnswers, contactPhone: string | null): string[] {
  const own = phoneDigits(contactPhone);
  if (!own) return [];
  return formInputFields(definition).filter((field) => {
    const typed = field.type === 'phone' ? phoneDigits(answers[field.id]) : '';
    return typed !== '' && !own.endsWith(typed) && !typed.endsWith(own);
  }).map((field) => field.id);
}

/**
 * Job web_forms.save_to: a finished linked draft's save_to fields on its contact, empty ones only; the fields whose
 * answer differs from the contact are kept on the draft (conflict_fields). Idempotent, so a retry is safe;
 * a draft or contact that is gone is nothing to do. Errors are thrown for the queue to retry (it logs ids only).
 */
export async function handleWebFormSaveToJob(accountId: string, { draftId }: { draftId: string }): Promise<'applied' | null> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ contact_id: string; phone: string | null; answers: FormAnswers; definition: unknown }[]>`
    SELECT d.contact_id::text AS contact_id, c.phone, d.answers, f.definition
    FROM web_form_drafts d JOIN web_forms f ON f.account_id=d.account_id AND f.id=d.form_id
      JOIN contacts c ON c.account_id=d.account_id AND c.id=d.contact_id
    WHERE d.account_id=${accountId}::uuid AND d.id=${draftId}::uuid AND d.status='finished' AND d.contact_id IS NOT NULL`, getWorkerPrisma());
  if (!row) return null;
  const definition = normaliseFormDefinition(row.definition), answers = row.answers ?? {};
  const { different } = await fillFormSaveTo(createAdminClient({ accountId, role: 'owner' }), accountId, row.contact_id, definition, answers);
  const conflicts = [...new Set([...different, ...differentPhones(definition, answers, row.phone)])];
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE web_form_drafts SET conflict_fields=${conflicts}::text[]
    WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid AND conflict_fields IS DISTINCT FROM ${conflicts}::text[]`, getWorkerPrisma());
  return 'applied';
}

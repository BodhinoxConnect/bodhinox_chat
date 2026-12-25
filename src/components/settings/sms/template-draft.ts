// v2.3-a: the template form's rules, the same as the server's parseSmsTemplate (which checks again).
import { SMS_BODY_MAX } from '@/lib/sms/config';
import { templateMarks } from '@/lib/sms/render';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import type { SmsCategory, SmsTag, SmsVariable } from '@/lib/sms/types';

export interface TemplateDraft {
  name: string; body: string;
  /** By place in the text; the tag counts only for an older {#var#} mark. */
  variables: { name: string; tag: SmsTag | '' }[];
  dltId: string; category: SmsCategory; isCode: boolean; senderId: string; host: string;
}
export const MAX_VARIABLES = 10;

export const toDraft = (template: SmsTemplateDto | null): TemplateDraft => ({
  name: template?.name ?? '', body: template?.body ?? '', variables: template?.variables ?? [], dltId: template?.dlt_template_id ?? '',
  category: template?.category ?? 'service_implicit', isCode: template?.is_code ?? false, senderId: template?.sender_id ?? '', host: template?.url_host ?? '',
});

/** The text as the server stores it: Windows line ends and outer spaces go. */
export const draftText = (draft: TemplateDraft) => draft.body.replace(/\r\n/g, '\n').trim();

/** One entry per mark of the text; `fixed` when the approved text itself names the tag. */
export function draftVariables(draft: TemplateDraft): { name: string; tag: SmsTag | ''; fixed: boolean }[] {
  return (templateMarks(draftText(draft)) ?? []).map((mark, i) => ({
    name: draft.variables[i]?.name ?? '', tag: mark === 'var' ? draft.variables[i]?.tag ?? '' : mark, fixed: mark !== 'var' }));
}
export const needsHost = (draft: TemplateDraft) => draftVariables(draft).some((v) => v.tag === 'url' || v.tag === 'urlott');

export type DraftProblem = 'required' | 'broken_mark' | 'too_many' | 'too_long' | 'variable_name' | 'variable_twice' | 'dlt_id' | 'host';
/** What is wrong, by field: name, body, dltId, sender, host, var-<place>, tag-<place>. */
export function draftProblems(draft: TemplateDraft): Record<string, DraftProblem> {
  const out: Record<string, DraftProblem> = {};
  const text = draftText(draft);
  if (!draft.name.trim()) out.name = 'required';
  if (!text) out.body = 'required';
  else if (text.length > SMS_BODY_MAX) out.body = 'too_long';
  else if (!templateMarks(text)) out.body = 'broken_mark';
  const variables = draftVariables(draft);
  if (variables.length > MAX_VARIABLES) out.body = 'too_many';
  variables.forEach((v, i) => {
    const name = v.name.trim();
    if (!name) out[`var-${i}`] = 'required';
    else if (!/^[\p{L}\p{M}\p{N}_ -]{1,40}$/u.test(name)) out[`var-${i}`] = 'variable_name';
    else if (variables.some((other, j) => j < i && other.name.trim() === name)) out[`var-${i}`] = 'variable_twice';
    if (!v.tag) out[`tag-${i}`] = 'required';
  });
  if (!/^[0-9]{10,25}$/.test(draft.dltId.trim())) out.dltId = draft.dltId.trim() ? 'dlt_id' : 'required';
  if (!draft.senderId) out.sender = 'required';
  if (needsHost(draft) && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(draft.host.trim())) out.host = draft.host.trim() ? 'host' : 'required';
  return out;
}

/** The body of POST /api/sms/templates and PUT /api/sms/templates/<id>. */
export function draftBody(draft: TemplateDraft) {
  return {
    name: draft.name.trim(), body: draftText(draft), variables: draftVariables(draft).map((v): SmsVariable => ({ name: v.name.trim(), tag: v.tag as SmsTag })),
    dlt_template_id: draft.dltId.trim(), category: draft.category, is_code: draft.isCode && draft.category !== 'promotional', sender_id: draft.senderId,
    url_host: needsHost(draft) ? draft.host.trim().toLowerCase() : null,
  };
}

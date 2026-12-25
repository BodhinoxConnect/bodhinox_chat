// v2.3-a: the template form's rules, the same as the server's parseSmsTemplate (which checks again).
import { SMS_BODY_MAX } from '@/lib/sms/config';
import { templateMarks } from '@/lib/sms/render';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import type { SmsCategory, SmsTag, SmsVariable } from '@/lib/sms/types';

export interface TemplateDraft {
  name: string; body: string;
  /** By place in the text; the tag counts only for an older {#var#} mark. */
  variables: { name: string; tag: SmsTag | '' }[];
  /** The last text without a broken mark: `variables` belong to its marks. */
  marked: string;
  dltId: string; category: SmsCategory; isCode: boolean; senderId: string; host: string;
}
export const MAX_VARIABLES = 10;

/** The text as the server stores it: Windows line ends and outer spaces go. */
const cleanText = (body: string) => body.replace(/\r\n/g, '\n').trim();
export const draftText = (draft: TemplateDraft) => cleanText(draft.body);

export const toDraft = (template: SmsTemplateDto | null): TemplateDraft => ({
  name: template?.name ?? '', body: template?.body ?? '', variables: template?.variables ?? [], marked: cleanText(template?.body ?? ''), dltId: template?.dlt_template_id ?? '',
  category: template?.category ?? 'service_implicit', isCode: template?.is_code ?? false, senderId: template?.sender_id ?? '', host: template?.url_host ?? '',
});

/** The equal characters at the start of both, or at the end. */
function shared(a: string, b: string, fromEnd = false): number {
  const max = Math.min(a.length, b.length);
  let n = 0;
  while (n < max && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n += 1;
  return n;
}

/**
 * The draft with another text. A mark keeps its name and tag only inside the unchanged beginning or end of the text; all others are cleared,
 * so that a name never moves to another mark. Where equal neighbours leave open which one went or came, neither counts as unchanged.
 */
export function withBody(draft: TemplateDraft, body: string): TemplateDraft {
  const next = { ...draft, body };
  const text = draftText(next);
  const marks = templateMarks(text);
  if (!marks || text === draft.marked) return next;
  const old = draft.marked;
  const start = shared(old, text);
  const end = shared(old, text, true);
  const shorter = Math.min(old.length, text.length);
  const count = (part: string) => templateMarks(part.slice(0, part.lastIndexOf('#}') + 2))?.length ?? 0;
  // The end part may begin inside a mark: count from its first whole one.
  const countEnd = (part: string) => { const open = part.indexOf('{#'); return open < 0 ? 0 : templateMarks(part.slice(open))?.length ?? 0; };
  const first = count(old.slice(0, Math.min(start, shorter - end)));
  const last = countEnd(old.slice(old.length - Math.min(end, shorter - start)));
  const oldCount = templateMarks(old)?.length ?? 0;
  return { ...next, marked: text, variables: marks.map((_, i) =>
    (i < first ? draft.variables[i] : i >= marks.length - last ? draft.variables[i - marks.length + oldCount] : undefined) ?? { name: '', tag: '' }) };
}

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
    else if (!/^[\u200c\u200d\p{L}\p{M}\p{N}_ -]{1,40}$/u.test(name)) out[`var-${i}`] = 'variable_name';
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

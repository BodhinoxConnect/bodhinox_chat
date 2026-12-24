// v2.4-f: pure checks of a visitor's answers against a web form's definition (the WhatsApp forms
// FormDefinition). Only the input fields of the screen being saved are kept; unknown keys, display
// fields and empty optional answers are dropped. Errors are codes per field id, never the value.
import { isCalendarDate } from '@/lib/appointments/time';
import { isInputField } from '@/lib/whatsapp/forms/definition';
import type { FormAnswer, FormAnswers } from '@/lib/whatsapp/forms/responses';
import type { FormDefinition, FormField } from '@/lib/whatsapp/forms/types';

export type AnswerErrorCode =
  | 'screen' | 'required' | 'too_short' | 'too_long' | 'invalid' | 'out_of_range' | 'invalid_option' | 'too_few' | 'too_many';
export interface AnswerError { field: string; code: AnswerErrorCode }
export type AnswersResult = { ok: true; answers: FormAnswers } | { ok: false; errors: AnswerError[] };

/** The longest text answer kept, whatever the field's own max says. */
export const TEXT_ANSWER_MAX = 4096;
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const PHONE_DIGITS = /^\+?\d{7,15}$/;

/** v2.4-g: the same email check the form applies (trimmed, at most 254 characters). */
export const isFormEmail = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length <= 254 && EMAIL.test(value.trim());

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const empty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0);

type Checked = { value: FormAnswer } | { error: AnswerErrorCode } | null;

function checkField(field: FormField, raw: unknown): Checked {
  if (empty(raw) || (field.type === 'opt_in' && raw === false)) {
    if (field.required) return { error: 'required' };
    return field.type === 'opt_in' && raw === false ? { value: false } : null;
  }
  const options = new Set((field.options ?? []).map((o) => o.id));
  switch (field.type) {
    case 'short_text':
    case 'long_text': {
      if (typeof raw !== 'string') return { error: 'invalid' };
      const value = raw.trim();
      if (value.length > TEXT_ANSWER_MAX || (field.max !== undefined && value.length > field.max)) return { error: 'too_long' };
      if (field.min !== undefined && value.length < field.min) return { error: 'too_short' };
      return { value };
    }
    case 'email': {
      if (typeof raw !== 'string') return { error: 'invalid' };
      const value = raw.trim();
      return value.length <= 254 && EMAIL.test(value) ? { value } : { error: 'invalid' };
    }
    case 'phone': {
      if (typeof raw !== 'string' || raw.length > 40) return { error: 'invalid' };
      const value = raw.replace(/[\s().-]/g, '');
      return PHONE_DIGITS.test(value) ? { value } : { error: 'invalid' };
    }
    case 'number': {
      const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim().length <= 30 ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(value)) return { error: 'invalid' };
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) return { error: 'out_of_range' };
      return { value };
    }
    case 'date':
      return isCalendarDate(raw) ? { value: raw } : { error: 'invalid' };
    case 'dropdown':
    case 'radio':
      return typeof raw === 'string' && options.has(raw) ? { value: raw } : { error: 'invalid_option' };
    case 'checkboxes': {
      if (!Array.isArray(raw) || raw.length > 50) return { error: 'invalid' };
      const value = [...new Set(raw)];
      if (!value.every((v): v is string => typeof v === 'string' && options.has(v))) return { error: 'invalid_option' };
      if (field.min !== undefined && value.length < field.min) return { error: 'too_few' };
      if (field.max !== undefined && value.length > field.max) return { error: 'too_many' };
      return { value };
    }
    case 'opt_in':
      return raw === true ? { value: true } : { error: 'invalid' };
    default:
      return null;
  }
}

function checkFields(fields: readonly FormField[], raw: Record<string, unknown>): AnswersResult {
  const answers: FormAnswers = {};
  const errors: AnswerError[] = [];
  for (const field of fields) {
    if (!isInputField(field.type)) continue;
    const checked = checkField(field, Object.hasOwn(raw, field.id) ? raw[field.id] : undefined);
    if (!checked) continue;
    if ('error' in checked) errors.push({ field: field.id, code: checked.error });
    else answers[field.id] = checked.value;
  }
  return errors.length ? { ok: false, errors } : { ok: true, answers };
}

/** The answers of one screen (0-based), checked; anything not an input of that screen is dropped. */
export function validateStepAnswers(definition: FormDefinition, screenIndex: number, raw: unknown): AnswersResult {
  const screen = Number.isInteger(screenIndex) ? definition.screens[screenIndex] : undefined;
  if (!screen) return { ok: false, errors: [{ field: '', code: 'screen' }] };
  return checkFields(screen.fields, record(raw) ?? {});
}

/** Every screen's answers checked again on finish (the definition may have changed since a step was saved). */
export function validateAllAnswers(definition: FormDefinition, answers: unknown): AnswersResult {
  return checkFields(definition.screens.flatMap((s) => s.fields), record(answers) ?? {});
}

/** The definition a visitor sees: the save_to mappings stay on the server. */
export function publicDefinition(definition: FormDefinition): FormDefinition {
  return {
    ...definition,
    screens: definition.screens.map((screen) => ({
      ...screen,
      fields: screen.fields.map((field) => {
        const copy = { ...field };
        delete copy.save_to;
        return copy;
      }),
    })),
  };
}

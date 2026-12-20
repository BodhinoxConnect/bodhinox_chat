// v2.4-g: the web form's "Send to Mailchimp" fields. Only an 'email' field and an 'opt_in' field are accepted; null clears; ignored while off.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FormDefinition } from '@/lib/whatsapp/forms/types';
import { emailToolFieldsFor, parseWebFormPatch, WebFormError } from './service';

const DEF: FormDefinition = {
  version: 1,
  screens: [{ id: 'ONE', title: 'One', button_label: 'Send', fields: [
    { id: 'name', type: 'short_text', label: 'Name', required: true },
    { id: 'email', type: 'email', label: 'Email', required: true },
    { id: 'agree', type: 'opt_in', label: 'Email me', required: false },
  ] }],
};
const NONE = { email_tool_email_field: null, email_tool_consent_field: null };
const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return e instanceof WebFormError ? `${e.status}:${e.code}` : String(e); } };

afterEach(() => { vi.unstubAllEnvs(); });

describe('parseWebFormPatch email tool fields', () => {
  it('ignores them while the switch is off, as any unknown key', () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
    expect(parseWebFormPatch({ email_tool_email_field: 'email' })).toEqual({});
  });

  it('accepts an id or null, and refuses anything else', () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    expect(parseWebFormPatch({ email_tool_email_field: 'email', email_tool_consent_field: null })).toEqual({ email_tool_email_field: 'email', email_tool_consent_field: null });
    for (const bad of [42, '', 'a b', 'x'.repeat(65), {}]) expect(code(() => parseWebFormPatch({ email_tool_email_field: bad }))).toBe('400:invalid');
  });
});

describe('emailToolFieldsFor', () => {
  it('accepts the email field and the opt-in field of the definition', () => {
    expect(emailToolFieldsFor(DEF, { email_tool_email_field: 'email', email_tool_consent_field: 'agree' }, NONE))
      .toEqual({ email_tool_email_field: 'email', email_tool_consent_field: 'agree' });
  });

  it('refuses a field of the wrong type or one the form does not have', () => {
    expect(code(() => emailToolFieldsFor(DEF, { email_tool_email_field: 'name' }, NONE))).toBe('400:invalid');
    expect(code(() => emailToolFieldsFor(DEF, { email_tool_consent_field: 'email' }, NONE))).toBe('400:invalid');
    expect(code(() => emailToolFieldsFor(DEF, { email_tool_email_field: 'missing' }, NONE))).toBe('400:invalid');
  });

  it('null clears, and a stored field the new definition no longer has is cleared', () => {
    expect(emailToolFieldsFor(DEF, { email_tool_email_field: null, email_tool_consent_field: null }, NONE)).toEqual(NONE);
    const without: FormDefinition = { ...DEF, screens: [{ ...DEF.screens[0], fields: DEF.screens[0].fields.filter((f) => f.id !== 'agree') }] };
    expect(emailToolFieldsFor(without, {}, { email_tool_email_field: 'email', email_tool_consent_field: 'agree' })).toEqual({ email_tool_consent_field: null });
  });
});

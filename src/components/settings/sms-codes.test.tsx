// v2.3-c: codes by SMS on the two-step page, the sign-in with Google, the team rule, the login phone and the "send me a code" button.
// No DOM here: a component is called as a function, its state lives in its own cells by call order, each effect runs once.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({
  calling: false, cells: [] as unknown[], next: 0, ran: new Set<string>(), params: '',
  calls: [] as { url: string; body: unknown }[],
  answer: (() => ({})) as (url: string, body: unknown) => unknown,
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    if (!h.calling) return actual.useState(initial);
    const cells = h.cells, i = h.next++;
    if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial;
    return [cells[i], (value: unknown) => { cells[i] = typeof value === 'function' ? value(cells[i]) : value; }];
  };
  const useEffect = (run: () => void, deps?: unknown[]) => {
    if (!h.calling) return actual.useEffect(run, deps);
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  const hooks = { useState, useEffect };
  return { ...actual, default: { ...actual, ...hooks }, ...hooks };
});
vi.mock('next-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-intl')>();
  const messages = (await import('../../../messages/en.json')).default;
  return { ...actual, useTranslations: (namespace: never) => actual.createTranslator({ locale: 'en', messages, namespace, timeZone: 'UTC' }) };
});
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(h.params), useRouter: () => ({}) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => 'a date' }) }));
// The dialog's window draws in a portal, which a server render leaves out.
vi.mock('@/components/ui/dialog', () => {
  const Part = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { Dialog: Part, DialogContent: Part, DialogDescription: Part, DialogFooter: Part, DialogHeader: Part, DialogTitle: Part };
});
vi.mock('@/lib/auth/client', () => ({
  createAuthClient: () => ({}),
  authFetch: async (url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    h.calls.push({ url, body });
    const answer = h.answer(url, body) as { error?: unknown };
    return Response.json(answer, { status: answer.error ? 409 : 200 });
  },
}));

import MfaPage from '@/app/(auth)/mfa/page';
import { GoogleSignIn } from '@/components/auth/google-sign-in';
import { codeNoteKey } from '@/lib/auth/code-note';
import { toast } from 'sonner';
import { EmailCodeButton } from './email-code-button';
import { MemberLoginPhoneDialog } from './member-login-phone-dialog';
import { TeamTwoStepCard } from './team-two-step-card';

type Props = Record<string, unknown> & { children?: ReactNode };
type Component = (props: never) => ReactNode;
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
async function open(component: Component, props: object = {}) {
  h.cells = []; h.ran.clear();
  const call = () => { h.next = 0; h.calling = true; try { return component(props as never); } finally { h.calling = false; } };
  call();
  await settle();
  const html = () => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{call()}</NextIntlClientProvider>);
  /** The element whose props match, in what the component draws itself. */
  const search = (match: (props: Props) => boolean, node: ReactNode): ReactElement<Props> | null => {
    if (Array.isArray(node)) { for (const child of node) { const hit = search(match, child); if (hit) return hit; } return null; }
    if (!isValidElement<Props>(node)) return null;
    return match(node.props) ? node : search(match, node.props.children);
  };
  const find = (match: (props: Props) => boolean) => search(match, call());
  const press = async (label: string) => {
    const button = find((p) => typeof p.onClick === 'function' && p.children === label);
    if (!button || button.props.disabled) throw new Error(`cannot press ${label}`);
    (button.props.onClick as () => void)();
    await settle();
  };
  const set = async (id: string, how: 'onChange' | 'onCheckedChange', value: unknown) => {
    (find((p) => p.id === id)!.props[how] as (v: unknown) => void)(value);
    await settle();
  };
  return { html, find, press, set };
}
/** The page is a Suspense around the part with the state. */
const mfaPage = () => open(((MfaPage() as ReactElement<{ children: ReactElement }>).props.children.type) as Component);
const typed = (value: string) => ({ target: { value } });
const buttonTag = (html: string, label: string) => html.match(new RegExp(`<button(?:(?!<button).)*?>${label}</button>`))?.[0] ?? null;
const text = en.MfaPage.sms;
const sms = { available: true, phoneEnding: '42', needsConfirmation: false, phoneSupported: true };
const policy = { required: false, enforced: false, satisfied: false, dueAt: null, allowEmail: true, emailAvailable: true, allowSms: true };

beforeEach(() => { h.calls = []; h.params = ''; vi.mocked(toast.success).mockClear(); vi.mocked(toast.error).mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('the two-step page', () => {
  it('without SMS from the server says nothing about it', async () => {
    for (const info of [{ enabled: false, method: null, policy: { ...policy, allowSms: undefined } }, { enabled: true, method: 'totp' },
      { enabled: true, method: 'whatsapp', whatsapp: { available: true, phoneEnding: '42', needsConfirmation: true } }]) {
      h.answer = () => info;
      const html = (await mfaPage()).html();
      expect(html).not.toContain('SMS');
      expect(html).not.toContain('sms-');
    }
  });

  it('offers SMS as the weakest choice, sends the password and confirms with the code', async () => {
    h.answer = (url) => url.endsWith('/mfa') ? { enabled: false, method: null, sms, policy }
      : url.endsWith('mfa-enroll') ? { method: 'sms', sent: true } : { recoveryCodes: ['AAAA-1111'] };
    const page = await mfaPage();
    expect(page.html()).toContain(text.weakest);
    expect(page.html()).toContain('Codes go to your number ending in 42.');
    expect(buttonTag(page.html(), text.setUp)).toContain('disabled=""');
    expect(buttonTag(page.html(), text.setUp)).toContain('aria-describedby="sms-number sms-weakest"');
    await page.set('currentPassword', 'onChange', typed('pw'));
    await page.press(text.setUp);
    expect(h.calls.at(-1)).toEqual({ url: '/api/auth/mfa-enroll', body: { currentPassword: 'pw', method: 'sms' } });
    expect(page.html()).toContain(text.sent);
    expect(page.html()).toContain(`>${text.code}</label>`);
    await page.set('code', 'onChange', typed('123456'));
    await page.press('Verify and enable');
    expect(page.html()).toContain(text.status);
    expect(page.html()).toContain('AAAA-1111');
  });

  it('at the send limit during setup speaks of another method, and goes back to the choice', async () => {
    h.answer = (url) => url.endsWith('/mfa') ? { enabled: false, method: null, sms, policy } : { method: 'sms', sent: false, limited: true };
    const page = await mfaPage();
    await page.set('currentPassword', 'onChange', typed('pw'));
    await page.press(text.setUp);
    // There are no recovery codes yet.
    expect(page.html()).toContain(text.limitedSetup);
    await page.press(text.other);
    expect(page.html()).not.toContain(text.limitedSetup);
    expect(buttonTag(page.html(), text.setUp)).not.toBeNull();
  });

  it('is not offered where the team refuses it, and cannot be pressed without a number it can reach', async () => {
    for (const over of [{ allowSms: false }, { allowEmail: false }]) {
      h.answer = () => ({ enabled: false, method: null, sms, policy: { ...policy, ...over } });
      expect((await mfaPage()).html()).not.toContain('SMS');
    }
    for (const [over, note] of [[{ phoneSupported: false }, 'Your number ending in 42 is not an Indian mobile number.'], [{ phoneEnding: null }, 'Ask your workspace owner to add your phone number in Settings']] as const) {
      h.answer = () => ({ enabled: false, passwordSet: true, sms: { ...sms, ...over } });
      const page = await mfaPage();
      await page.set('currentPassword', 'onChange', typed('pw'));
      expect(page.html()).toContain(note);
      expect(buttonTag(page.html(), text.setUp)).toContain('disabled=""');
    }
  });

  it('names each refusal, and tells a reached limit apart', async () => {
    let send: unknown = {};
    h.answer = (url) => url.endsWith('/mfa') ? { enabled: true, method: 'sms', sms } : send;
    const page = await mfaPage();
    for (const [code, message] of Object.entries(text.errors)) {
      send = { error: { code, message: 'x' } };
      await page.press(text.send);
      expect(page.html()).toContain(message);
    }
    send = { ok: true, sent: false, limited: true };
    await page.press(text.send);
    expect(page.html()).toContain(text.limited);
    send = { ok: true, sent: false };
    await page.press(text.send);
    expect(page.html()).toContain(text.notSent);
  });

  it('someone who uses SMS can always ask for a code and move to the app', async () => {
    h.answer = () => ({ enabled: true, method: 'sms' });
    const html = (await mfaPage()).html();
    for (const part of [text.status, text.codeOrRecovery, text.weakest]) expect(html).toContain(part);
    expect(buttonTag(html, text.send)).not.toBeNull();
    expect(buttonTag(html, 'Switch to an authenticator app')).not.toBeNull();
  });

  it('a session held because the team refuses SMS sees only the app', async () => {
    h.answer = () => ({ enabled: true, method: 'sms', sms, whatsapp: { available: true, phoneEnding: '42', needsConfirmation: false },
      policy: { ...policy, required: true, enforced: true, allowSms: false } });
    const html = (await mfaPage()).html();
    expect(html).toContain(text.refused);
    expect(buttonTag(html, 'Switch to an authenticator app')).not.toBeNull();
    for (const other of [text.setUp, text.send, 'Code on WhatsApp', 'Use codes by email']) expect(buttonTag(html, other)).toBeNull();
  });

  it('confirms a new number by SMS and sends the next code to that number', async () => {
    h.answer = (url) => url.endsWith('/mfa') ? { enabled: true, method: 'sms', sms: { ...sms, needsConfirmation: true } }
      : url.endsWith('mfa-enroll') ? { method: 'sms', sent: true } : { ok: true, sent: true };
    const page = await mfaPage();
    await page.set('currentPassword', 'onChange', typed('pw'));
    await page.press('Confirm your new number');
    expect(h.calls.at(-1)!.body).toEqual({ currentPassword: 'pw', method: 'sms' });
    await page.press('Send a new code');
    expect(h.calls.at(-1)).toEqual({ url: '/api/auth/mfa-email-send', body: { target: 'new-number' } });
  });
});

describe('signing in', () => {
  it('has a line for a code by SMS', () => {
    expect([codeNoteKey('sms', true), codeNoteKey('sms', false), codeNoteKey('whatsapp', true), codeNoteKey('email', true)])
      .toEqual(['smsCodeSent', 'codeNotDelivered', 'whatsappCodeSent', 'emailCodeSent']);
    expect([codeNoteKey('sms', false, true), codeNoteKey('whatsapp', false, true), codeNoteKey('sms', true, true), codeNoteKey('email', false, true)])
      .toEqual(['codeLimited', 'codeLimited', 'smsCodeSent', 'emailCodeNotSent']);
  });
  it('after Google says that the code came by SMS and can send a new one', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ configured: true }));
    h.params = 'google=mfa&method=sms';
    const html = (await open(GoogleSignIn as Component)).html();
    expect(html).toContain(en.LoginPage.smsCodeSent);
    expect(html).toContain(`>${text.codeOrRecovery}</label>`);
    expect(buttonTag(html, en.LoginPage.sendNewCode)).not.toBeNull();
    h.params = 'google=mfa&method=sms&sent=0';
    expect((await open(GoogleSignIn as Component)).html()).toContain(en.LoginPage.codeNotDelivered);
    vi.unstubAllGlobals();
  });
});

describe('the team rule', () => {
  const t = en.Settings.security.teamTwoStep;
  const state = { requireMfa: false, allowEmail: true, allowSms: true, graceEndsAt: null, emailAvailable: true, ownerMethod: 'totp',
    members: [{ userId: 'u', name: 'Asha', email: null, role: 'agent', method: 'sms' }] };
  it('has no SMS switch while it is off, but still names a member’s SMS codes', async () => {
    h.answer = () => state;
    const html = (await open(TeamTwoStepCard as Component, { canEdit: true })).html();
    expect(html).not.toContain('two-step-allow-sms');
    expect(html).toContain(`>${t.appOnly}<`);
    expect(html).toContain(t.description);
    expect(html).toContain(`>${t.methodSms}<`);
  });
  it('turns SMS off and on; the other switches leave it out', async () => {
    vi.stubEnv('NEXT_PUBLIC_MFA_SMS_CODE_ENABLED', 'true');
    let saved: Record<string, unknown> = state;
    h.answer = (_url, body) => (saved = { ...saved, ...(body as object) });
    const card = await open(TeamTwoStepCard as Component, { canEdit: true });
    expect(card.html()).toContain(t.appOnlyNoSentCodes);
    expect(card.html()).toContain(t.descriptionSent);
    expect(card.html()).toMatch(new RegExp(`<label[^>]*for="two-step-allow-sms"[^>]*><span[^>]*>${t.allowSms}<`));
    await card.set('two-step-allow-sms', 'onCheckedChange', false);
    expect(h.calls.at(-1)!.body).toEqual({ requireMfa: false, allowEmail: true, allowSms: false });
    await card.set('require-two-step', 'onCheckedChange', true);
    expect(h.calls.at(-1)!.body).toEqual({ requireMfa: true, allowEmail: true });
    // Allowing it again needs the owner's code, which goes with the same rule.
    h.answer = (_url, body) => ((body as { mfaCode?: string }).mfaCode ? { ...saved, ...(body as object) } : { error: { code: 'mfa_required' } });
    await card.set('two-step-allow-sms', 'onCheckedChange', true);
    await card.set('team-two-step-code', 'onChange', typed('123456'));
    (card.find((p) => typeof p.onSubmit === 'function')!.props.onSubmit as (e: object) => void)({ preventDefault() {} });
    await settle();
    expect(h.calls.at(-1)!.body).toEqual({ requireMfa: true, allowEmail: true, allowSms: true, mfaCode: '123456' });
    h.answer = () => ({ error: { code: 'owner_mfa_required' } });
    await card.set('two-step-allow-sms', 'onCheckedChange', false);
    expect(card.html()).toContain(t.enrolFirst);
  });
  it('hides the SMS switch while only the app counts, and an admin cannot use it', async () => {
    vi.stubEnv('NEXT_PUBLIC_MFA_SMS_CODE_ENABLED', 'true');
    h.answer = () => ({ ...state, allowEmail: false });
    expect((await open(TeamTwoStepCard as Component, { canEdit: true })).html()).not.toContain('two-step-allow-sms');
    h.answer = () => state;
    const admin = await open(TeamTwoStepCard as Component, { canEdit: false });
    expect(admin.find((p) => p.id === 'two-step-allow-sms')!.props.disabled).toBe(true);
  });
});

describe('the login phone and the code button', () => {
  const t = en.Settings.members.loginPhone;
  const dialog = () => open(MemberLoginPhoneDialog as Component, { member: { user_id: 'u', name: 'Asha' }, onClose() {} });
  const named = (value: string) => value.replace('{name}', 'Asha');
  it('names WhatsApp, SMS or both', async () => {
    h.answer = () => ({ phone: null, status: 'none', usesWhatsApp: false });
    vi.stubEnv('NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED', 'true');
    const before = (await dialog()).html();
    expect(before).toContain(named(t.description));
    expect(before).not.toContain('SMS');
    vi.stubEnv('NEXT_PUBLIC_MFA_SMS_CODE_ENABLED', 'true');
    const both = (await dialog()).html();
    expect(both).toContain(named(t.descriptionBoth));
    expect(both).toContain(t.hintSms);
    vi.stubEnv('NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED', '');
    expect((await dialog()).html()).toContain(named(t.descriptionSms));
  });
  it('can still remove a number that is not listed but used for SMS codes', async () => {
    h.answer = () => ({ phone: null, status: 'none', usesWhatsApp: false, usesSms: true });
    expect(buttonTag((await dialog()).html(), t.remove)).not.toBeNull();
    h.answer = () => ({ phone: null, status: 'none', usesWhatsApp: false });
    expect(buttonTag((await dialog()).html(), t.remove)).toBeNull();
  });
  it.each([['sms', 'smsSend', 'smsSent'], ['whatsapp', 'whatsappSend', 'whatsappSent'], ['email', 'send', 'sent']] as const)('sends a code by %s', async (method, send, sent) => {
    const words = en.Settings.security.emailCode;
    h.answer = (url) => (url.endsWith('/mfa') ? { method } : { ok: true, sent: true });
    const button = await open(EmailCodeButton as Component);
    await button.press(words[send]);
    expect(toast.success).toHaveBeenCalledWith(words[sent]);
    h.answer = () => ({ ok: true, sent: false, limited: true });
    await button.press(words[send]);
    expect(toast.error).toHaveBeenCalledWith(words.limited);
  });
  it('shows no code button to someone with an app or no second step', async () => {
    for (const method of ['totp', null, undefined]) {
      h.answer = () => ({ method });
      expect((await open(EmailCodeButton as Component)).html()).toBe('');
    }
  });
});

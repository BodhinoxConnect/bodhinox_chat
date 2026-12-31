import { after, NextResponse } from 'next/server';
import { z } from 'zod';
import { readContent } from '@/app/(marketing)/markdown';
import { getAuthPrisma } from '@/lib/db/prisma';
import { PHONE_APP_NEXT_PATH } from './callback';
import { AuthError, UnauthorizedError } from './errors';
import { checkAuthEmailTransport, sendAuthEmail } from './email';
import { userEmailLocale } from './user-email-locale';
import { deliveryTestEmail } from './email-content';
import {
  appOrigin,
  assertCsrf,
  assertOrigin,
  hashToken,
  randomToken,
} from './csrf';
import {
  clearDeviceLinkCookie,
  clearSessionCookies,
  clearVerifyCookie,
  cookieNames,
  deviceLinkCookieName,
  readCookie,
  setAccessCookie,
  setDeviceCookie,
  setRecoveryCookie,
  setSessionCookies,
} from './cookies';
import { loginDeviceAlertsEnabled } from './device-alerts-config';
import { approveDevice, blockDevice, DEVICE_TOKEN, DeviceApprovalRequiredError, deviceLinkStatus, signInClient } from './device-trust';
import {
  assertMutation,
  requireSession,
  resolveEnrollmentSession,
} from './session';
import {
  disableMfa,
  enrollEmailMfa,
  enrollMfa,
  enrollSmsMfa,
  enrollWhatsAppMfa,
  getMfaInfo,
  hasOwnPassword,
  MfaRequiredError,
  sendEmailCodeForSession,
  stepUpMfa,
  verifyMfaEnrollment,
  type CodeSendNote,
} from './mfa';
import { mfaTeamEnforcementEnabled } from './mfa-config';
import { mfaPolicyFor } from './mfa-policy';
import { deleteMyAccount } from './account-deletion';
import { requestIp, requestIpKey } from './request-ip';
import { tokenSessionSlidingEnabled } from './session-lifetime';
import { checkRateLimit, RATE_LIMITS, rateLimitResponse } from '@/lib/rate-limit';
import {
  enforceAuthRateLimit,
  isRecoveryTokenValid,
  isVerifyTokenValid,
  login,
  refreshTokenMember,
  requestEmail,
  requestEmailChange,
  resetPassword,
  revokeSessions,
  rotateRefreshToken,
  currentTermsVersion,
  signup,
  switchTenant,
  updatePassword,
  verifyEmailToken,
  type IssuedSession,
} from './service';

const email = z.string().email().max(254);
const password = z.string().min(1).max(1024);
const code = z.string().max(100).optional();
function json(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}
/**
 * Per-client-IP caps on top of the per-email ones, so one address cycling through many emails is
 * slowed too. Same durable limiter and same generic 429 as the per-email limits (no enumeration).
 */
export const AUTH_IP_LIMITS: Record<string, { action: string; maximum: number; windowSeconds: number }> = {
  login: { action: 'login-ip', maximum: 30, windowSeconds: 900 },
  'token-login': { action: 'login-ip', maximum: 30, windowSeconds: 900 },
  signup: { action: 'signup-ip', maximum: 10, windowSeconds: 3600 },
  'reset-request': { action: 'email-request-ip', maximum: 10, windowSeconds: 3600 },
  'verify-request': { action: 'email-request-ip', maximum: 10, windowSeconds: 3600 },
  'device-approve': { action: 'device-link-ip', maximum: 30, windowSeconds: 900 },
  'device-block': { action: 'device-link-ip', maximum: 30, windowSeconds: 900 },
};
async function enforceIpLimit(request: Request, action: string): Promise<void> {
  const limit = AUTH_IP_LIMITS[action];
  if (limit) await enforceAuthRateLimit(limit.action, requestIpKey(request), limit.maximum, limit.windowSeconds);
}
export function authError(error: unknown): NextResponse {
  if (error instanceof AuthError) {
    const response = json(
      {
        error: {
          message: error.message,
          code: error.code,
          // v1.4-q and v1.4-r: the second step is a code by email or on WhatsApp, and whether one is on its way.
          ...(error instanceof MfaRequiredError && error.method !== 'totp'
            ? { method: error.method, sent: error.sent === true, ...(error.limited ? { limited: true } : {}) }
            : {}),
        },
      },
      error.status
    );
    // The same browser is recognised once the emailed link approved it.
    if (error instanceof DeviceApprovalRequiredError) setDeviceCookie(response, error.deviceToken);
    return response;
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return json(
      { error: { message: 'Invalid request', code: 'invalid_input' } },
      400
    );
  // Never log request/cookie/password material or DB connection strings.
  console.error(
    'Authentication operation failed',
    error instanceof Error ? error.name : 'unknown'
  );
  return json(
    {
      error: {
        message: 'Authentication service unavailable',
        code: 'unavailable',
      },
    },
    503
  );
}
async function body(request: Request): Promise<unknown> {
  if (!request.headers.get('content-type')?.includes('application/json'))
    throw new AuthError('JSON content required', 400);
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError('JSON body required', 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > 8192) {
      await reader.cancel();
      throw new AuthError('Request is too large', 413);
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function assertPreauthCsrf(request: Request): void {
  assertOrigin(request);
  const token = readCookie(request, cookieNames().csrf);
  if (!token)
    throw new AuthError('Reload the page and try again', 403, 'csrf_missing');
  assertCsrf(request, hashToken(token));
}
export function assertTokenClient(request: Request): void {
  if (
    new URL(request.url).protocol !== 'https:' ||
    new URL(appOrigin()).protocol !== 'https:' ||
    request.headers.has('cookie') ||
    request.headers.has('origin') ||
    [...request.headers.keys()].some((name) => name.startsWith('sec-fetch-'))
  ) {
    throw new AuthError(
      'Token-client mode requires HTTPS and a non-browser request without cookies',
      403,
      'invalid_client_mode'
    );
  }
}
function tokenResponse(issued: IssuedSession & { deviceToken?: string; enrollmentOnly?: boolean }): NextResponse {
  return json({
    access_token: issued.accessToken,
    refresh_token: issued.refreshToken,
    csrf_token: issued.csrfToken,
    token_type: 'Bearer',
    expires_in: 900,
    refresh_expires_at: issued.expiresAt.toISOString(),
    ...(issued.deviceToken ? { device_token: issued.deviceToken } : {}),
    ...(issued.enrollmentOnly ? { enrollment_required: true } : {}),
  });
}
/** Phone app sign-up and email requests: the website action each one is, so both count on the same limits. */
const TOKEN_SIGNUP_ACTIONS: Record<string, 'signup' | 'reset-request' | 'verify-request'> = {
  'token-signup': 'signup',
  'token-reset-request': 'reset-request',
  'token-verify-request': 'verify-request',
};
/**
 * Answers before the address is looked up; the rest runs on after the answer. So neither the answer,
 * its time nor a failed email tells whether the address has an account. A later failure is only logged.
 */
async function answerBeforeLookup(run: (onChecked: () => void) => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let checked = false;
    const work = run(() => {
      checked = true;
      resolve();
    }).then(resolve, (error) => {
      if (!checked) return reject(error);
      console.error('Phone app sign-up or email request failed after its answer', error instanceof Error ? error.name : 'unknown');
    });
    after(work); // A restart waits for it, as long as the host's draining time allows.
  });
}
async function tokenSignup(request: Request, action: 'signup' | 'reset-request' | 'verify-request'): Promise<NextResponse> {
  assertTokenClient(request);
  await enforceAuthRateLimit(`global-${action}`, 'application', action === 'signup' ? 100 : 1000, 900);
  await enforceIpLimit(request, action);
  const input = await body(request);
  const clientMode = z.literal('token');
  if (action !== 'signup') {
    const parsed = z.object({ clientMode, email }).strict().parse(input);
    await answerBeforeLookup((onChecked) => requestEmail(
      { email: parsed.email, purpose: action === 'reset-request' ? 'reset' : 'verify', next: PHONE_APP_NEXT_PATH }, onChecked));
    return json({ ok: true });
  }
  // The website's sign-up fields without `next` and `invite`: invitations stay on the website.
  const { email: address, password: chosen, fullName, workspaceName, termsVersion } = z
    .object({
      clientMode,
      email,
      password,
      fullName: z.string().min(1).max(200),
      workspaceName: z.string().max(200).optional(),
      termsVersion: z.string().max(40).optional(),
    })
    .strict()
    .parse(input);
  try {
    await answerBeforeLookup((onChecked) => signup(
      { email: address, password: chosen, fullName, workspaceName, termsVersion, next: PHONE_APP_NEXT_PATH }, onChecked));
  } catch (error) {
    if (!(error instanceof AuthError) || error.code !== 'terms_required') throw error;
    // The website's checkbox covers both documents, so the app shows both.
    const termsText = `${readContent('legal', 'terms')}\n\n${readContent('legal', 'privacy')}`;
    return json({ error: { message: error.message, code: error.code, termsVersion: currentTermsVersion(), termsText } }, 409);
  }
  return json({ ok: true });
}
export async function handleAuthGet(
  request: Request,
  action: string
): Promise<NextResponse> {
  try {
    // What the phone app's sign-in page may offer, before anyone is signed in. Nothing else goes in here.
    if (action === 'app-options')
      return json({ sign_up: process.env.TOKEN_SIGNUP_ENABLED === 'true', google: false });
    if (action === 'email-status') {
      const context = await requireSession(request);
      if (context.role !== 'owner') throw new AuthError('Owner access required', 403, 'forbidden');
      await enforceAuthRateLimit('email-status', context.userId, 5, 900);
      return json(await checkAuthEmailTransport());
    }
    if (action === 'csrf') {
      const response = json({ ok: true });
      // Keep the session CSRF cookie stable: replacing it here would desynchronize its database hash.
      if (!readCookie(request, cookieNames().csrf))
        response.cookies.set(cookieNames().csrf, randomToken(), {
          secure: process.env.NODE_ENV === 'production',
          httpOnly: false,
          sameSite: 'strict',
          path: '/',
          maxAge: 86400,
        });
      return response;
    }
    if (action === 'recovery') {
      const token = readCookie(request, cookieNames().recovery);
      return json({ valid: !!token && (await isRecoveryTokenValid(token)) });
    }
    if (action === 'verify-status') {
      const token = readCookie(request, cookieNames().verify);
      return json({ valid: !!token && (await isVerifyTokenValid(token)) });
    }
    if (action === 'device-link' && loginDeviceAlertsEnabled()) {
      const token = readCookie(request, deviceLinkCookieName());
      return json(token && DEVICE_TOKEN.test(token) ? await deviceLinkStatus(token) : { valid: false });
    }
    if (action === 'session') {
      const context = await resolveEnrollmentSession(request);
      if (!context) return json({ session: null }, 401);
      // v1.4-q: this session may only set up two-step login, which the workspace requires.
      const mfaRequired = context.enrollmentOnly === true;
      const mfaDueAt = mfaTeamEnforcementEnabled()
        ? (await mfaPolicyFor(getAuthPrisma(), context.userId, context.accountId)).dueAt
        : null;
      // Only while TERMS_VERSION is set: whether this user still has to accept it (a non-blocking banner).
      const terms = currentTermsVersion();
      const termsPending = terms
        ? !(await getAuthPrisma().$queryRaw<{ ok: boolean }[]>`
            SELECT terms_version=${terms} AS ok FROM auth_users WHERE id=${context.userId}::uuid`)[0]?.ok
        : false;
      // The demo workspace (accounts.is_demo) shows a "messages are not sent" notice in the app shell.
      const demo = (await getAuthPrisma().$queryRaw<{ is_demo: boolean }[]>`
        SELECT is_demo FROM accounts WHERE id=${context.accountId}::uuid`)[0]?.is_demo === true;
      return json({
        session: {
          user: context.user,
          expires_at: context.expiresAt,
          accountId: context.accountId,
          role: context.role,
          mfaRequired,
          ...(mfaDueAt ? { mfaDueAt: mfaDueAt.toISOString() } : {}),
          ...(terms ? { termsVersion: terms, termsPending } : {}),
          ...(demo ? { demo: true } : {}),
          // v3.2-a: this member has a custom role, so the browser reads GET /api/account/my-access.
          ...(context.customRole ? { customRole: true } : {}),
        },
      });
    }
    if (action === 'mfa') {
      const context = await resolveEnrollmentSession(request);
      if (!context) throw new UnauthorizedError();
      return json({
        ...(await getMfaInfo(context)),
        passwordSet: await hasOwnPassword(context),
      });
    }
    return json({ error: { message: 'Not found' } }, 404);
  } catch (error) {
    return authError(error);
  }
}
export async function handleAuthPost(
  request: Request,
  action: string
): Promise<NextResponse> {
  try {
    const ip = requestIp(request); // For the audit log; null when unknown.
    const deviceAction = action === 'device-approve' || action === 'device-block';
    if (deviceAction && !loginDeviceAlertsEnabled()) return json({ error: { message: 'Not found' } }, 404);
    if (Object.hasOwn(TOKEN_SIGNUP_ACTIONS, action)) {
      if (process.env.TOKEN_SIGNUP_ENABLED !== 'true')
        return json({ error: { message: 'Not found', code: 'not_enabled' } }, 404);
      return await tokenSignup(request, TOKEN_SIGNUP_ACTIONS[action]);
    }
    if (action === 'token-login' || action === 'token-refresh') {
      assertTokenClient(request);
      await enforceAuthRateLimit(`global-${action}`, 'application', 1000, 900);
      await enforceIpLimit(request, action);
      const input = await body(request);
      if (action === 'token-login') {
        const parsed = z
          .object({
            clientMode: z.literal('token'),
            email,
            password,
            mfaCode: code,
            accountId: z.string().uuid().optional(),
            // A token client has no cookies: it keeps the device_token it was given and sends it back.
            ...(loginDeviceAlertsEnabled() ? { deviceToken: z.string().regex(DEVICE_TOKEN).optional() } : {}),
          })
          .strict()
          .parse(input);
        const { deviceToken, ...credentials } = parsed as typeof parsed & { deviceToken?: string };
        const client = signInClient(request);
        try {
          return tokenResponse(
            await login(credentials, { userAgent: request.headers.get('user-agent'), ip, clientMode: 'token',
              ...(client ? { client: { ...client, deviceToken: deviceToken ?? null } } : {}) })
          );
        } catch (error) {
          if (!(error instanceof DeviceApprovalRequiredError)) throw error;
          return json({ error: { message: error.message, code: error.code }, device_token: error.deviceToken }, error.status);
        }
      }
      const parsed = z
        .object({
          clientMode: z.literal('token'),
          refreshToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        })
        .strict()
        .parse(input);
      // Before the renewal, so a refusal uses nothing up: the same refresh token works again later.
      if (tokenSessionSlidingEnabled()) {
        const member = await refreshTokenMember(parsed.refreshToken);
        const limit = member ? await checkRateLimit(`token-refresh:${member}`, RATE_LIMITS.tokenRefresh) : null;
        if (limit && !limit.success) return rateLimitResponse(limit);
      }
      const incoming = new Headers(request.headers);
      incoming.set('x-csrf-token', parsed.csrfToken);
      return tokenResponse(
        await rotateRefreshToken(
          parsed.refreshToken,
          new Request(request.url, { headers: incoming }),
          true
        )
      );
    }
    if (
      [
        'login',
        'signup',
        'reset-request',
        'verify-request',
        'reset',
        'verify-email',
        'refresh',
      ].includes(action) || deviceAction
    ) {
      assertPreauthCsrf(request);
      if (action !== 'refresh')
        await enforceAuthRateLimit(
          `global-${action}`,
          'application',
          action === 'signup' ? 100 : 1000,
          900
        );
      await enforceIpLimit(request, action);
      if (action === 'refresh') {
        const token = readCookie(request, cookieNames().refresh);
        if (!token) throw new UnauthorizedError();
        const response = json({ ok: true });
        setSessionCookies(response, await rotateRefreshToken(token, request));
        return response;
      }
      const input = await body(request);
      if (action === 'login') {
        const parsed = z
          .object({
            email,
            password,
            mfaCode: code,
            accountId: z.string().uuid().optional(),
          })
          .strict()
          .parse(input);
        const response = json({ ok: true });
        const client = signInClient(request);
        // Record the device at sign-in, as Google sign-in does.
        const issued = await login(parsed, { userAgent: request.headers.get('user-agent'), ip, ...(client ? { client } : {}) });
        setSessionCookies(response, issued);
        if (issued.deviceToken) setDeviceCookie(response, issued.deviceToken);
        return response;
      }
      if (deviceAction) {
        z.object({}).strict().parse(input);
        const token = readCookie(request, deviceLinkCookieName());
        if (!token || !DEVICE_TOKEN.test(token))
          throw new AuthError('This link is invalid or expired', 400, 'link_invalid');
        await enforceAuthRateLimit('device-link', hashToken(token));
        if (action === 'device-approve') {
          await approveDevice(token, ip);
          const response = json({ ok: true });
          clearDeviceLinkCookie(response);
          return response;
        }
        const resetToken = await blockDevice(token, ip);
        const response = json({ ok: true, next: '/reset-password' });
        clearSessionCookies(response);
        clearDeviceLinkCookie(response);
        setRecoveryCookie(response, resetToken);
        return response;
      }
      if (action === 'signup') {
        await signup(
          z
            .object({
              email,
              password,
              fullName: z.string().min(1).max(200),
              // The business name: becomes the new workspace's name (and its link name). Ignored with an invite.
              workspaceName: z.string().max(200).optional(),
              next: z.string().max(2048).optional(),
              // Any string: signup() answers a malformed link with the same 410 as a dead one.
              invite: z.string().max(256).optional(),
              // The terms version accepted on the form; required only while TERMS_VERSION is set.
              termsVersion: z.string().max(40).optional(),
            })
            .strict()
            .parse(input)
        );
        return json({ ok: true });
      }
      if (action === 'reset-request' || action === 'verify-request') {
        const parsed = z
          .object({ email, next: z.string().max(2048).optional() })
          .strict()
          .parse(input);
        await requestEmail({
          ...parsed,
          purpose: action === 'reset-request' ? 'reset' : 'verify',
        });
        return json({ ok: true });
      }
      if (action === 'verify-email') {
        const parsed = z.object({ password }).strict().parse(input);
        const token = readCookie(request, cookieNames().verify);
        if (!token)
          throw new AuthError('This link is invalid or expired', 400, 'link_invalid');
        // Each guess costs a password check; cap them per link like reset links.
        await enforceAuthRateLimit('verify-token', hashToken(token));
        await verifyEmailToken(token, parsed.password, ip);
        const response = json({ ok: true });
        clearVerifyCookie(response);
        return response;
      }
      const parsed = z
        .object({ password, mfaCode: code })
        .strict()
        .parse(input);
      const token = readCookie(request, cookieNames().recovery);
      if (!token)
        throw new UnauthorizedError('Request a new password reset link');
      await enforceAuthRateLimit('reset-token', hashToken(token));
      await resetPassword(token, parsed.password, parsed.mfaCode, ip);
      const response = json({ ok: true });
      clearSessionCookies(response);
      return response;
    }
    const restrictedAction =
      action.startsWith('mfa-') ||
      action === 'logout' ||
      action === 'logout-all';
    const context = restrictedAction
      ? await resolveEnrollmentSession(request)
      : await requireSession(request);
    if (!context) throw new UnauthorizedError();
    await assertMutation(request, context);
    if (action === 'logout' || action === 'logout-all') {
      await revokeSessions(context, action === 'logout-all', ip);
      const response = json({ ok: true });
      clearSessionCookies(response);
      return response;
    }
    const input = await body(request);
    if (action === 'email-test') {
      if (context.role !== 'owner') throw new AuthError('Owner access required', 403, 'forbidden');
      z.object({}).strict().parse(input);
      await enforceAuthRateLimit('email-test', context.userId, 3, 900);
      await sendAuthEmail({
        from: process.env.AUTH_EMAIL_FROM,
        to: context.user.email,
        ...deliveryTestEmail(await userEmailLocale(context.userId, context.accountId)),
      });
      return json({ ok: true });
    }
    if (action === 'switch') {
      const parsed = z
        .object({
          accountId: z.string().uuid(),
          clientMode: z.literal('token').optional(),
        })
        .strict()
        .parse(input);
      if (parsed.clientMode) assertTokenClient(request);
      else if (request.headers.has('authorization'))
        throw new AuthError('Declare token client mode', 400);
      const switched = await switchTenant(context, parsed.accountId, ip);
      if (parsed.clientMode)
        return json({
          access_token: switched.accessToken,
          token_type: 'Bearer',
          expires_in: 900,
        });
      const response = json({ ok: true });
      setAccessCookie(response, switched.accessToken);
      return response;
    }
    if (action === 'password') {
      const parsed = z
        .object({ password, currentPassword: password, mfaCode: code })
        .strict()
        .parse(input);
      await enforceAuthRateLimit('password', context.userId);
      await updatePassword(
        context,
        parsed.password,
        parsed.currentPassword,
        parsed.mfaCode
      );
      const response = json({ ok: true });
      clearSessionCookies(response);
      return response;
    }
    if (action === 'email-change') {
      const parsed = z
        .object({ email, currentPassword: password, mfaCode: code })
        .strict()
        .parse(input);
      await requestEmailChange(
        context,
        parsed.email,
        parsed.currentPassword,
        parsed.mfaCode
      );
      return json({ ok: true });
    }
    if (action === 'terms-accept') {
      // Existing users accepting the current terms from the banner (only while TERMS_VERSION is set).
      const parsed = z.object({ termsVersion: z.string().max(40) }).strict().parse(input);
      const terms = currentTermsVersion();
      if (!terms || parsed.termsVersion !== terms)
        throw new AuthError('These terms are not current. Reload the page.', 409, 'terms_outdated');
      await getAuthPrisma().$executeRaw`UPDATE auth_users SET terms_version=${terms},terms_accepted_at=NOW()
        WHERE id=${context.userId}::uuid AND disabled_at IS NULL`;
      return json({ ok: true });
    }
    if (action === 'account-delete') {
      const parsed = z
        .object({ currentPassword: password.optional(), mfaCode: code })
        .strict()
        .parse(input);
      await enforceAuthRateLimit('account-delete', context.userId, 5, 3600);
      const result = await deleteMyAccount(context, {
        password: parsed.currentPassword,
        mfaCode: parsed.mfaCode,
      });
      const response = json({ ok: true, closedWorkspaces: result.closedWorkspaces });
      clearSessionCookies(response);
      return response;
    }
    if (action === 'user') {
      const parsed = z
        .object({ fullName: z.string().min(1).max(200) })
        .strict()
        .parse(input);
      await getAuthPrisma().$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE auth_users SET full_name=${parsed.fullName} WHERE id=${context.userId}::uuid AND disabled_at IS NULL`;
        await tx.$executeRaw`UPDATE profiles SET full_name=${parsed.fullName},updated_at=NOW() WHERE user_id=${context.userId}::uuid`;
      });
      return json({ ok: true });
    }
    if (action.startsWith('mfa-')) {
      await enforceAuthRateLimit('mfa', context.userId);
      if (action === 'mfa-enroll') {
        const parsed = z
          .object({
            currentPassword: password.optional(),
            method: z.enum(['totp', 'email', 'whatsapp', 'sms']).optional(),
          })
          .strict()
          .parse(input);
        if (parsed.method === 'email')
          return json(await enrollEmailMfa(context, parsed.currentPassword));
        if (parsed.method === 'whatsapp')
          return json(await enrollWhatsAppMfa(context, parsed.currentPassword));
        if (parsed.method === 'sms')
          return json(await enrollSmsMfa(context, parsed.currentPassword));
        // Without a password of its own, a recent Google sign-in on this session confirms it.
        return json(await enrollMfa(context, parsed.currentPassword));
      }
      if (action === 'mfa-email-send') {
        // Since v1.4-r "send me my code", also on WhatsApp and (v2.3-c) by SMS.
        const { target } = z.object({ target: z.literal('new-number').optional() }).strict().parse(input);
        const note: CodeSendNote = {};
        return json({ ok: true, sent: await sendEmailCodeForSession(context, target, note), ...note });
      }
      if (action === 'mfa-verify') {
        const parsed = z
          .object({ code: z.string().regex(/^\d{6}$/) })
          .strict()
          .parse(input);
        return json({
          recoveryCodes: await verifyMfaEnrollment(context, parsed.code, ip),
        });
      }
      if (action === 'mfa-step-up') {
        // Re-confirms the authenticator for this session only (platform administration needs a recent one).
        const parsed = z
          .object({ code: z.string().min(1).max(100) })
          .strict()
          .parse(input);
        const verifiedAt = await stepUpMfa(context, parsed.code);
        return json({ ok: true, mfaVerifiedAt: verifiedAt.toISOString() });
      }
      if (action === 'mfa-disable') {
        const parsed = z
          .object({
            currentPassword: password,
            code: z.string().min(1).max(100),
          })
          .strict()
          .parse(input);
        await disableMfa(context, parsed.currentPassword, parsed.code);
        const response = json({ ok: true });
        clearSessionCookies(response);
        return response;
      }
    }
    return json({ error: { message: 'Not found' } }, 404);
  } catch (error) {
    return authError(error);
  }
}

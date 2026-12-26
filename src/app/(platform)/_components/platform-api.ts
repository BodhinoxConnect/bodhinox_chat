'use client';

// Client helper for the console pages: every page loads its data from
// /api/platform/*, which checks the platform admin again on each call. When
// the session's MFA confirmation ages out mid-visit, the call asks the step-up
// dialog (platform-step-up.tsx) for a code and runs again once confirmed, so
// nothing typed on the page is lost. The server checks MFA before it does
// anything, so the refused call had no effect and running it again is safe.

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';

export class PlatformApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = 'PlatformApiError';
  }
}

export type StepUpKind = 'step_up' | 'enroll';
/** Opens the step-up dialog; resolves true once the session is confirmed again, false when dismissed. */
export type StepUpHandler = (kind: StepUpKind) => Promise<boolean>;

let stepUpHandler: StepUpHandler | null = null;
let pendingStepUp: Promise<boolean> | null = null;

/** The dialog registers itself here while mounted (returns the unregister function). */
export function setStepUpHandler(handler: StepUpHandler | null): () => void {
  stepUpHandler = handler;
  return () => {
    if (stepUpHandler === handler) stepUpHandler = null;
  };
}

/** One dialog for every call refused at the same time. */
function askStepUp(kind: StepUpKind): Promise<boolean> {
  if (!stepUpHandler) return Promise.resolve(false);
  pendingStepUp ??= stepUpHandler(kind).finally(() => { pendingStepUp = null; });
  return pendingStepUp;
}

const STEP_UP: Record<string, StepUpKind> = { mfa_step_up_required: 'step_up', mfa_enrollment_required: 'enroll' };

export async function platformApi<T>(path: string, init?: { method?: string; body?: unknown }, retried = false): Promise<T> {
  const response = await authFetch(path, init?.body === undefined ? { method: init?.method ?? 'GET' } : {
    method: init.method ?? 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(init.body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : typeof data?.error?.code === 'string' ? data.error.code : 'failed';
    const kind = response.status === 403 ? STEP_UP[code] : undefined;
    if (kind && !retried) {
      if (!stepUpHandler) {
        // No dialog mounted (should not happen inside the console): the layout shows the form after a reload.
        window.location.reload();
      } else if (kind === 'step_up' && (await askStepUp(kind))) {
        return platformApi<T>(path, init, true);
      } else if (kind === 'enroll') {
        await askStepUp(kind);
      }
    }
    throw new PlatformApiError(response.status, code);
  }
  return data as T;
}

/**
 * POST to a console endpoint that answers with a file (the Subscribers CSV): the file and whether the server cut it
 * short. A lapsed MFA confirmation asks the step-up dialog and runs once more, as platformApi does.
 */
export async function platformDownload(path: string, body: unknown, retried = false): Promise<{ blob: Blob; truncated: boolean }> {
  const response = await authFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const code = typeof data?.code === 'string' ? data.code : 'failed';
    if (response.status === 403 && STEP_UP[code] === 'step_up' && !retried && (await askStepUp('step_up'))) return platformDownload(path, body, true);
    throw new PlatformApiError(response.status, code);
  }
  return { blob: await response.blob(), truncated: response.headers.get('X-Export-Truncated') === '1' };
}

/**
 * GET one console resource when the component opens (and again when `path` changes): the data, an
 * error (the PlatformApiError, or another failure), `retry`, and `refresh`, which keeps the data (and
 * what was typed beside it) until the new answer is here. Only the latest request, or data set after it, may
 * write: a slower earlier answer, or its failure, is dropped.
 */
export function usePlatformData<T>(path: string) {
  const [state, setState] = useState<{ path: string; data: T | null; error: unknown }>({ path, data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    let live = true;
    const mine = ++latest.current;
    const wanted = () => live && mine === latest.current;
    platformApi<T>(path).then(
      (data) => { if (wanted()) setState({ path, data, error: null }); },
      (error: unknown) => { if (wanted()) setState({ path, data: null, error: error ?? new Error('failed') }); },
    );
    return () => { live = false; };
  }, [path, attempt]);
  const current = state.path === path;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    /** Replace the data with a server answer (after a save). */
    setData: (data: T) => { latest.current++; setState({ path, data, error: null }); },
    retry: () => { setState({ path, data: null, error: null }); setAttempt((n) => n + 1); },
    /** Rejects when this request failed and none came after it. */
    refresh: async () => {
      const mine = ++latest.current;
      try {
        const data = await platformApi<T>(path);
        if (mine === latest.current) setState((now) => (now.path === path ? { path, data, error: null } : now));
      } catch (error) {
        if (mine === latest.current) throw error;
      }
    },
  };
}

/** The error code of a failed call, for `t(\`errors.${code}\`)` with a generic fallback. */
export function errorCode(error: unknown, known: readonly string[]): string {
  return error instanceof PlatformApiError && known.includes(error.code) ? error.code : 'failed';
}

/** The admin's role does not include the action (403 platform_forbidden): retrying cannot help. */
export const isForbidden = (error: unknown) => error instanceof PlatformApiError && error.status === 403 && error.code === 'platform_forbidden';

/**
 * The words for a failed action: "Your role cannot do this" for a role refusal (mapped once, here),
 * else the page's own message for the code (`text(code)`), with 'failed' for anything unknown.
 */
export function useErrorText() {
  const t = useTranslations('Platform');
  return (error: unknown, known: readonly string[], text: (code: string) => string) =>
    (isForbidden(error) ? t('roleCannot') : text(errorCode(error, known)));
}

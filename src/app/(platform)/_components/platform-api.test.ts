// A console call refused for an aged-out MFA confirmation asks the step-up dialog and runs again once
// confirmed, instead of reloading the page (which lost anything the admin had typed).
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ responses: [] as { status: number; body: unknown }[], calls: [] as { path: string; init: RequestInit }[] }));

vi.mock('@/lib/auth/client', () => ({
  authFetch: async (path: string, init: RequestInit) => {
    h.calls.push({ path, init });
    const next = h.responses.shift() ?? { status: 500, body: null };
    return new Response(JSON.stringify(next.body), { status: next.status });
  },
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { isForbidden, platformApi, PlatformApiError, setStepUpHandler } from './platform-api';

const STEP_UP = { status: 403, body: { code: 'mfa_step_up_required' } };

afterEach(() => {
  h.responses = [];
  h.calls = [];
  setStepUpHandler(null);
  vi.unstubAllGlobals();
});

describe('platformApi and the MFA step-up', () => {
  it('asks for a code, then sends the same request again', async () => {
    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    h.responses = [STEP_UP, { status: 200, body: { saved: true } }];
    await expect(platformApi('/api/platform/x', { method: 'PUT', body: { reason: 'typed by the admin' } })).resolves.toEqual({ saved: true });
    expect(handler).toHaveBeenCalledWith('step_up');
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1].init.body).toBe(JSON.stringify({ reason: 'typed by the admin' }));
    expect(h.calls[1].init.method).toBe('PUT');
  });

  it('fails with the refusal when the admin closes the dialog, and never retries twice', async () => {
    setStepUpHandler(async () => false);
    h.responses = [STEP_UP];
    await expect(platformApi('/api/platform/x')).rejects.toMatchObject({ status: 403, code: 'mfa_step_up_required' });
    expect(h.calls).toHaveLength(1);

    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    h.responses = [STEP_UP, STEP_UP];
    await expect(platformApi('/api/platform/x')).rejects.toBeInstanceOf(PlatformApiError);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(3);
  });

  it('shows one dialog for calls refused at the same time', async () => {
    let release: (ok: boolean) => void = () => {};
    const handler = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve; }));
    setStepUpHandler(handler);
    h.responses = [STEP_UP, STEP_UP, { status: 200, body: 1 }, { status: 200, body: 2 }];
    const both = Promise.all([platformApi('/a'), platformApi('/b')]);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    release(true);
    await expect(both).resolves.toEqual([1, 2]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not retry a missing factor; it shows the set-up note and fails', async () => {
    const handler = vi.fn(async () => false);
    setStepUpHandler(handler);
    h.responses = [{ status: 403, body: { code: 'mfa_enrollment_required' } }];
    await expect(platformApi('/api/platform/x')).rejects.toMatchObject({ code: 'mfa_enrollment_required' });
    expect(handler).toHaveBeenCalledWith('enroll');
    expect(h.calls).toHaveLength(1);
  });

  it('reloads only when no dialog is mounted', async () => {
    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload } });
    h.responses = [STEP_UP];
    await expect(platformApi('/api/platform/x')).rejects.toBeInstanceOf(PlatformApiError);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('tells a role refusal apart from other errors', async () => {
    h.responses = [{ status: 403, body: { code: 'platform_forbidden' } }];
    const error = await platformApi('/api/platform/x').catch((e: unknown) => e);
    expect(isForbidden(error)).toBe(true);
    expect(isForbidden(new PlatformApiError(400, 'invalid'))).toBe(false);
    expect(isForbidden(new Error('platform_forbidden'))).toBe(false);
  });
});

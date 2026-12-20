'use client';

// The workspace switcher's data (GET /api/account/workspaces, the caller's own memberships) and its
// pure row models, shared by the sidebar's account menu and the /workspaces page. Switching goes
// only through the existing switch mutation, then a full load of the app's home so every cache
// and realtime channel starts in the new workspace.

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { authFetch } from '@/lib/auth/client';
import type { AccountRole } from '@/lib/auth/roles';
import { createClient } from '@/lib/data/client';

export interface WorkspaceItem {
  accountId: string;
  name: string;
  slug: string | null;
  role: AccountRole;
  current: boolean;
  isDemo: boolean;
  whatsappNumbers: number;
  instagramAccounts: number;
  channels: { whatsapp: string[]; instagram: string[] };
}

/** Other workspaces listed in the account menu before "All workspaces". */
export const SWITCHER_MAX = 6;

/** The account menu's rows: the current workspace, up to SWITCHER_MAX others, and how many more there are. */
export function switcherRows(workspaces: readonly WorkspaceItem[], max = SWITCHER_MAX) {
  const others = workspaces.filter((w) => !w.current);
  return { current: workspaces.find((w) => w.current) ?? null, others: others.slice(0, max), more: Math.max(0, others.length - max) };
}

/** One channel's names and how many more it has than names shown (unnamed numbers, or past the first 3). */
export function channelNames(names: readonly string[], total: number): { names: string[]; extra: number } {
  return { names: [...names], extra: Math.max(0, total - names.length) };
}

/** The menu's one-line summary: names of both channels, then "+N more"; empty when there are no channels. */
export function channelSummary(w: Pick<WorkspaceItem, 'channels' | 'whatsappNumbers' | 'instagramAccounts'>): { names: string[]; extra: number } {
  const whatsapp = channelNames(w.channels.whatsapp, w.whatsappNumbers);
  const instagram = channelNames(w.channels.instagram, w.instagramAccounts);
  return { names: [...whatsapp.names, ...instagram.names], extra: whatsapp.extra + instagram.extra };
}

/** Loads the list; `load` runs again on demand (the menu reloads it each time it opens). */
export function useWorkspaces(options: { auto?: boolean } = {}) {
  const auto = options.auto ?? true;
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[] | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setError(false);
    try {
      const res = await authFetch('/api/account/workspaces', { cache: 'no-store' });
      const body = (res.ok ? await res.json() : null) as { workspaces?: WorkspaceItem[] } | null;
      if (!Array.isArray(body?.workspaces)) throw new Error('workspaces unavailable');
      setWorkspaces(body.workspaces);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    if (auto) void load();
  }, [auto, load]);

  return { workspaces, error, load };
}

/**
 * Switch the session to a workspace the caller is a member of (switchTenant refuses any other),
 * then load the app's home in full. Resolves the failure, so the caller can say so and stay.
 */
export async function switchWorkspace(accountId: string): Promise<{ code?: string } | null> {
  const switched = await createClient().auth.switchAccount(accountId);
  if (switched.error) return switched.error;
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate reload after the tenant switch
  window.location.assign('/dashboard');
  return null;
}

/** The `Workspaces` message for a refused switch the person can do something about; null for any other failure. */
export function switchRefusal(code: string | undefined): 'deviceApprovalRequired' | 'mfaEnrollmentRequired' | 'ipNotAllowed' | null {
  if (code === 'device_approval_required') return 'deviceApprovalRequired';
  if (code === 'ip_not_allowed') return 'ipNotAllowed';
  return code === 'mfa_enrollment_required' ? 'mfaEnrollmentRequired' : null;
}
/** Says why a switch was refused. Two-step login (v1.4-q) is set up from where the person is now, so it links there. */
export function toastSwitchFailure(t: ReturnType<typeof useTranslations<'Workspaces'>>, code: string | undefined, fallback: string): void {
  const refusal = switchRefusal(code);
  toast.error(refusal ? t(refusal) : fallback, refusal === 'mfaEnrollmentRequired'
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- /mfa is outside the app shell
    ? { action: { label: t('setUpTwoStep'), onClick: () => window.location.assign('/mfa?next=/workspaces') } }
    : undefined);
}

/** switchWorkspace with a busy flag for disabling the menu or buttons, and a toast when it fails. */
export function useWorkspaceSwitch() {
  const t = useTranslations('Workspaces');
  const [switching, setSwitching] = useState<string | null>(null);
  const open = useCallback(async (accountId: string) => {
    setSwitching(accountId);
    const failure = await switchWorkspace(accountId);
    if (!failure) return;
    toastSwitchFailure(t, failure.code, t('switchFailed'));
    setSwitching(null);
  }, [t]);
  return { switching, open };
}

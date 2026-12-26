'use client';

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { createClient } from '@/lib/data/client';
import { authFetch, type Session, type User } from '@/lib/auth/client';
import { DEFAULT_CURRENCY } from '@/lib/currency';
import {
  canEditSettings as canEditSettingsFor,
  canManageMembers as canManageMembersFor,
  canSendMessages as canSendMessagesFor,
  isAccountRole,
  type AccountRole,
} from '@/lib/auth/roles';
import { parseAccess, roleIn, unknownAccess, type MemberAccess } from '@/lib/auth/member-access';
import { AreaContext } from '@/hooks/area-context';
import { forgetPlaces } from '@/components/inbox/saved-places';
import { forgetChatTabs } from '@/components/inbox/chat-tabs-storage';

interface Profile {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  /**
   * Opted-in beta feature keys for this account. No current feature
   * reads this — Flows was the last user and went to soft-GA in PR
   * #134 — but the column survives for future beta gates.
   */
  beta_features: string[];
  account_id: string | null;
  account_role: AccountRole | null;
}

interface AccountSummary {
  id: string;
  name: string;
  /** Default deal currency (ISO-4217). NOT NULL DEFAULT 'USD' in the
   *  DB (migration 021); narrowed to DEFAULT_CURRENCY when absent. */
  default_currency: string;
}

/**
 * Whether we managed to establish what this user may do.
 *
 * `unlinked` and `error` are the states worth surfacing: every RLS
 * policy checks `account_id = app_account_id()` and every `useCan`
 * gate returns false without a role, so in both the app silently
 * becomes read-only — the whole UI renders, and nothing saves. That is
 * indistinguishable from a bug unless we say so (issue #471).
 */
export type AccountStatus =
  /** Profile row still in flight. */
  | 'loading'
  /** Account + role resolved; normal operation. */
  | 'ready'
  /** Signed in, but no profile row / no account / no role on it. */
  | 'unlinked'
  /** The profile lookup itself failed after retrying. */
  | 'error';

export interface AuthContextValue {
  user: User | null;
  profile: Profile | null;
  /**
   * Session-level loading. Flips to false as soon as we know whether
   * a user is signed in, *without* waiting for the profile row. Use
   * this for chrome (sidebar / header) that can render with just the
   * user object.
   */
  loading: boolean;
  /**
   * Profile-row loading. Stays true until `fetchProfile` settles
   * (success, missing row, or error). Code that branches on
   * `profile.beta_features` MUST gate on this — otherwise it sees the
   * `{ loading: false, profile: null }` window during initial load
   * and may take the "not opted in" branch incorrectly.
   */
  profileLoading: boolean;
  signOut: () => Promise<void>;
  /** Re-fetch the current user's profile row — call after a save from
   *  the settings form so header/sidebar reflect the change without a
   *  full page reload. */
  refreshProfile: () => Promise<void>;

  // ----------------------------------------------------------
  // Account-scoped context (added by the account-sharing series)
  //
  // All of these are nullable until `profileLoading` is false.
  // After the profile resolves they're guaranteed to be set,
  // because migration 017 made `account_id` / `account_role`
  // NOT NULL on `profiles`.
  // ----------------------------------------------------------

  /**
   * Outcome of resolving this user's account + role. Anything other
   * than `ready` means writes will be rejected — render
   * `<AccountAccessAlert />` (already mounted in the dashboard shell)
   * rather than letting the user discover it one failed save at a time.
   */
  accountStatus: AccountStatus;
  /** Underlying message when `accountStatus` is 'error' / 'unlinked'. */
  accountStatusDetail: string | null;
  /** Account id the current user belongs to. Null while loading. */
  accountId: string | null;
  /**
   * Role within that account. Null while loading. With a custom role (v3.2-a): the level of the screen's area
   * (AreaScope), null for no access; the booleans below follow it.
   */
  accountRole: AccountRole | null;
  /** Only for a member with a custom role: its name and levels. Read it through useAreaAccess (use-area.tsx). */
  access: MemberAccess | null;
  /** Lightweight account meta — id + name + default_currency. Null while loading. */
  account: AccountSummary | null;
  /** Account default deal currency. Falls back to DEFAULT_CURRENCY
   *  while loading or when no account is resolved, so callers can use
   *  it unconditionally. */
  defaultCurrency: string;
  /** True if `accountRole === 'owner'`. */
  isOwner: boolean;
  /** True if `accountRole === 'admin'` (does NOT include owner — use canManageMembers for "admin or above"). */
  isAdmin: boolean;
  /** True if `accountRole === 'agent'`. */
  isAgent: boolean;
  /** True if `accountRole === 'viewer'`. */
  isViewer: boolean;
  /** True if the caller can manage members (admin+). */
  canManageMembers: boolean;
  /** True if the caller can edit account-wide settings (admin+). */
  canEditSettings: boolean;
  /** True if the caller can send messages and edit operational data (agent+). */
  canSendMessages: boolean;
}

/** How often an open tab reads a custom role again, besides when the member returns to the tab. */
const ACCESS_REFRESH_MS = 60_000;

/** The member's custom role, or null when it could not be read (tried twice). */
export async function fetchAccess(): Promise<MemberAccess | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await authFetch('/api/account/my-access', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      const access = response.ok ? parseAccess(await response.json()) : null;
      if (access) return access;
    } catch {
      // Tried again, then the caller's fallback.
    }
  }
  return null;
}

/** The role and what follows from it, for the whole app or for one area. */
function roleFlags(role: AccountRole | null) {
  return {
    accountRole: role,
    isOwner: role === 'owner',
    isAdmin: role === 'admin',
    isAgent: role === 'agent',
    isViewer: role === 'viewer',
    canManageMembers: role ? canManageMembersFor(role) : false,
    canEditSettings: role ? canEditSettingsFor(role) : false,
    canSendMessages: role ? canSendMessagesFor(role) : false,
  };
}

/** Exported for tests; the app reads it through useAuth. */
export const AuthContext = createContext<AuthContextValue | null>(null);

/** Attempts at the profile lookup, including the first. */
const PROFILE_FETCH_ATTEMPTS = 2;
const PROFILE_FETCH_RETRY_MS = 1500;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shape of the `profiles` select below. */
interface ProfileRow {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  beta_features: string[] | null;
  account_id: string | null;
  account_role: string | null;
}

/**
 * AuthProvider — wrap this around the dashboard layout.
 * Makes ONE getSession() call for the whole tree instead of one per
 * component, avoiding internal lock contention in the db client.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [access, setAccess] = useState<MemberAccess | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the account/role couldn't be established, when it couldn't.
  // Null on the happy path.
  const [statusDetail, setStatusDetail] = useState<string | null>(null);
  // Tracked separately from `loading`. The session settles fast (one
  // local cookie read); the profile fetch crosses the network and
  // settles later. Callers that gate on `profile.*` need to know which
  // window they're in — see the type doc above.
  const [profileLoading, setProfileLoading] = useState(true);

  // Tracks the user ID we've successfully initiated/completed fetching
  // a profile for. This prevents redundant re-fetches and toggling
  // profileLoading back to true on window focus events/token refresh.
  const lastFetchedUserIdRef = useRef<string | null>(null);
  const lastFetchedAccountIdRef = useRef<string | null>(null);

  // v3.2-a: the user and workspace whose custom role is loaded, null without one.
  const accessForRef = useRef<string | null>(null);
  const accessLoadRef = useRef<Promise<void> | null>(null);
  /**
   * A member with a custom role waits for its levels before the app shows, so no closed page flashes in the menu.
   * Returns null at once for everyone else (and when the levels are already here): nothing changes for them.
   */
  const syncAccess = useCallback((session: Session | null): Promise<void> | null => {
    const key = session?.customRole ? `${session.user.id}:${session.accountId}` : null;
    if (key === accessForRef.current) return accessLoadRef.current;
    accessForRef.current = key;
    accessLoadRef.current = null;
    setAccess(null);
    if (!session || !key) return null;
    return (accessLoadRef.current = fetchAccess().then((next) => {
      if (accessForRef.current !== key) return;
      accessLoadRef.current = null;
      setAccess(next ?? unknownAccess(session.role));
    }));
  }, []);

  // An owner's edit of the role reaches an open tab: every minute while it is seen, on return to it and when the
  // connection is back. (Giving or
  // ending a custom role signs the member out, as every role change does.)
  const limited = access !== null;
  useEffect(() => {
    if (!limited) return;
    const reload = async () => {
      const key = accessForRef.current;
      if (document.visibilityState !== 'visible') return;
      const next = await fetchAccess();
      if (next && key && accessForRef.current === key)
        setAccess((shown) => (JSON.stringify(shown) === JSON.stringify(next) ? shown : next));
    };
    const timer = setInterval(() => void reload(), ACCESS_REFRESH_MS);
    const onVisible = () => void reload();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [limited]);

  // Shared across init, auth-state-change listener, and the exposed
  // refreshProfile() callback. Reads the current session's user id and
  // pulls the matching profile row along with its account summary.
  const fetchProfile = useCallback(async (userId: string) => {
    const db = createClient();
    setProfileLoading(true);
    setStatusDetail(null);
    lastFetchedUserIdRef.current = userId;
    try {
      const {
        data: { session },
      } = await db.auth.getSession();
      if (!session || session.user.id !== userId) {
        setStatusDetail('No active workspace membership');
        return;
      }
      lastFetchedAccountIdRef.current = session.accountId;
      let data: ProfileRow | null = null;
      for (let attempt = 1; ; attempt++) {
        const result = await db
          .from('profiles')
          .select<ProfileRow>(
            'id, full_name, email, avatar_url, role, beta_features, account_id, account_role'
          )
          .eq('user_id', userId)
          .maybeSingle();

        if (!result.error) {
          data = result.data;
          break;
        }

        const error = result.error;
        console.error('[AuthProvider] fetchProfile error:', {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        // One hiccup here used to lock the session read-only for good:
        // the profile stayed null, so every `useCan` gate answered
        // false and no page offered a way to recover (issue #471).
        // Retry, then hand the reason to the UI.
        if (attempt < PROFILE_FETCH_ATTEMPTS) {
          await sleep(PROFILE_FETCH_RETRY_MS);
          continue;
        }
        lastFetchedUserIdRef.current = null;
        setStatusDetail(error.message);
        return;
      }

      if (data) {
        // Membership resolved on the server is the authorization authority.
        data.account_id = session.accountId;
        data.account_role = session.role;
        // Load the account with a plain lookup by id instead of an
        // embedded FK join. The embed (`account:accounts!inner(...)`)
        // forces PostgREST to resolve the profiles.account_id →
        // accounts.id relationship from its schema cache; a stale cache
        // (common right after a migration adds the FK) makes it fail
        // hard with PGRST200 and blanks the whole profile — the user
        // then loses account context everywhere (issue #294). A point
        // lookup by id needs no relationship inference, so the profile
        // (with account_id / account_role) still resolves even if the
        // account name lookup itself can't.
        let accountRow: AccountSummary | null = null;
        if (data.account_id) {
          const { data: account, error: accountErr } = await db
            .from('accounts')
            // default_currency added in migration 021; narrowed to the
            // USD fallback below for older schemas where it reads null.
            .select('id, name, default_currency')
            .eq('id', data.account_id)
            .maybeSingle();
          if (accountErr) {
            console.error('[AuthProvider] fetchAccount error:', {
              message: accountErr.message,
              details: accountErr.details,
              hint: accountErr.hint,
              code: accountErr.code,
            });
          } else if (account) {
            accountRow = {
              id: account.id,
              name: account.name,
              default_currency: account.default_currency ?? DEFAULT_CURRENCY,
            };
          }
        }

        // Narrow the DB enum into our AccountRole union. The DB
        // constraint should make this unconditional, but a future
        // migration that broadens the enum without updating TS would
        // otherwise crash here — fall back to null and let UI gates
        // treat the caller as least-privileged.
        const accountRole = isAccountRole(data.account_role)
          ? data.account_role
          : null;

        setProfile({
          id: data.id,
          full_name: data.full_name,
          email: data.email,
          avatar_url: data.avatar_url,
          role: data.role,
          // `beta_features` is `NOT NULL DEFAULT ARRAY[]` in the DB, but
          // narrow defensively in case the column hasn't been migrated yet
          // (older deployments running 011 lazily) — `null` reads as no
          // opt-ins, which is the safe default for any future beta gate.
          beta_features: data.beta_features ?? [],
          account_id: data.account_id ?? null,
          account_role: accountRole,
        });
        setAccount(accountRow);
        if (!data.account_id || !accountRole) {
          // The row exists but carries no tenancy. Migration 017 made
          // both columns NOT NULL for new signups, so this is a user
          // whose bootstrap didn't complete (handle_new_user swallows a
          // failure as a WARNING) or one predating that migration.
          // Every insert and update they attempt will be denied by RLS.
          setStatusDetail(
            `profile ${data.id} has no ${!data.account_id ? 'account_id' : 'account_role'}`
          );
        }
      } else {
        lastFetchedUserIdRef.current = null;
        setStatusDetail('no profiles row for the signed-in user');
      }
    } catch (err) {
      console.error('[AuthProvider] fetchProfile threw:', err);
      lastFetchedUserIdRef.current = null;
      setStatusDetail(
        err instanceof Error ? err.message : 'profile fetch failed'
      );
    } finally {
      setProfileLoading(false);
    }
  }, []);

  useEffect(() => {
    const db = createClient();
    let mounted = true;

    // No time limit here: a slow answer is not a signed-out user. Ending the wait early sent people on
    // slow connections to /login, and from there to Home, losing the page they had opened.
    const init = async () => {
      try {
        const {
          data: { session },
          error,
        } = await db.auth.getSession();

        if (error)
          console.error('[AuthProvider] getSession error:', error.message);

        if (!mounted) return;
        const currentUser = session?.user ?? null;
        setUser(currentUser);

        if (currentUser) {
          // Don't block session loading on profile fetch — chrome
          // (header, sidebar) can render from the user object alone,
          // profile enriches async. Callers that need to branch on
          // profile data gate on `profileLoading` instead.
          fetchProfile(currentUser.id);
          const levels = syncAccess(session);
          if (levels) await levels;
        } else {
          // No user → no profile to load. Flip profileLoading off so
          // pages that gate on it don't wait forever on the logged-out
          // path (the route guard or redirect should fire instead).
          setProfileLoading(false);
        }
      } catch (err) {
        console.error('[AuthProvider] init threw:', err);
      } finally {
        // Another workspace's levels may be loading by now: its own load ends the wait.
        if (mounted && !accessLoadRef.current) setLoading(false);
      }
    };

    init();

    const {
      data: { subscription },
    } = db.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      const currentUser = session?.user ?? null;
      setUser(currentUser);

      if (currentUser) {
        if (
          currentUser.id !== lastFetchedUserIdRef.current ||
          session?.accountId !== lastFetchedAccountIdRef.current
        ) {
          fetchProfile(currentUser.id);
        }
      } else {
        lastFetchedUserIdRef.current = null;
        lastFetchedAccountIdRef.current = null;
        setProfile(null);
        setAccount(null);
        setProfileLoading(false);
      }

      const levels = syncAccess(session);
      setLoading(!!levels);
      if (levels) void levels.then(() => { if (mounted && !accessLoadRef.current) setLoading(false); });
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [fetchProfile, syncAccess]);

  const signOut = useCallback(async () => {
    const db = createClient();
    const result = await db.auth.signOut();
    if (result.error) throw new Error(result.error.message);
    forgetPlaces();
    forgetChatTabs();
    setUser(null);
    setProfile(null);
    setAccount(null);
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- clear the complete cookie-bound application state after revocation
    window.location.href = '/login';
  }, []);

  const refreshProfile = useCallback(async () => {
    if (!user?.id) return;
    await fetchProfile(user.id);
  }, [user?.id, fetchProfile]);

  // Derive the role booleans once per profile change rather than on
  // every consumer render. Cheap regardless, but the memo also gives
  // each derived value a stable identity for React.memo / useEffect
  // dependencies downstream.
  const derived = useMemo(() => {
    const role = profile?.account_role ?? null;
    return { ...roleFlags(role), accountId: profile?.account_id ?? null };
  }, [profile?.account_role, profile?.account_id]);

  // Signed out is not a broken account — the shell redirects to /login
  // before anything reads this.
  const accountStatus: AccountStatus = !user
    ? 'loading'
    : profileLoading
      ? 'loading'
      : !profile
        ? 'error'
        : derived.accountId && derived.accountRole
          ? 'ready'
          : 'unlinked';

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        profileLoading,
        signOut,
        refreshProfile,
        account,
        defaultCurrency: account?.default_currency ?? DEFAULT_CURRENCY,
        accountStatus,
        accountStatusDetail: statusDetail,
        access,
        ...derived,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

/**
 * useAuth — read the shared auth state from context.
 * Must be used inside an <AuthProvider>.
 */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  const area = useContext(AreaContext);
  if (!ctx) {
    // Fallback for components rendered outside the provider (shouldn't
    // happen in normal flow, but don't crash the page). Account state
    // collapses to least-privileged null — every `canX` boolean is
    // false so UI gates fail closed.
    return {
      user: null,
      profile: null,
      loading: false,
      profileLoading: false,
      signOut: async () => {
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- reset application state when the auth provider is unavailable
        window.location.href = '/login';
      },
      refreshProfile: async () => {},
      account: null,
      defaultCurrency: DEFAULT_CURRENCY,
      // Outside the provider there is nothing to resolve yet — 'loading'
      // keeps the access alert from firing on, say, the login page.
      accountStatus: 'loading',
      accountStatusDetail: null,
      accountId: null,
      accountRole: null,
      access: null,
      isOwner: false,
      isAdmin: false,
      isAgent: false,
      isViewer: false,
      canManageMembers: false,
      canEditSettings: false,
      canSendMessages: false,
    };
  }
  // Until the profile is here there is no role, custom or not.
  return ctx.access && ctx.accountRole ? { ...ctx, ...roleFlags(roleIn(ctx, area)) } : ctx;
}

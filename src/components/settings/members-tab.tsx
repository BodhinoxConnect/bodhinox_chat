'use client';
import { authFetch } from "@/lib/auth/client";

// ============================================================
// MembersTab — Settings → Members
//
// Two stacked sections:
//   1. Roster   — every member of the account. Admin+ can change a
//                 teammate's role inline and remove them. Owner row
//                 is non-editable everywhere (transfer is its own
//                 separate flow, deferred to a later PR).
//   2. Pending  — outstanding invite links. Admin+ can revoke. The
//                 plaintext URL is gone after the create dialog
//                 closes, so we surface a "revoke + new link" hint
//                 rather than pretending we can resurface it.
//
// Role-gating
//   The tab itself is reachable by any member, but mutation buttons
//   are wrapped in `<RequireRole min="admin">` / `useCan` so an
//   agent or viewer sees the roster read-only. The server-side
//   RPCs (set_member_role, remove_account_member) double-check
//   the role anyway.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Eye,
  EyeOff,
  Mail,
  Radio,
  MailX,
  CircleCheck,
  CircleMinus,
  Clock,
  Phone,
  Trash2,
} from 'lucide-react';

import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
} from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { RequireRole } from '@/components/auth/require-role';
import { useAuth } from '@/hooks/use-auth';
import { usePresence } from '@/hooks/use-presence';
import type { AccountRole } from '@/lib/auth/roles';
import { presenceLabel, summarize, type ManualStatus } from '@/lib/presence';
import { refreshManualAway, useStatusV2Available } from '@/lib/presence-manual';
import {
  PRESENCE_DOT_CLASS,
  PresenceDot,
} from '@/components/presence/presence-dot';
import { InviteMemberDialog } from './invite-member-dialog';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsLoading, SettingsMoreMenu } from './settings-row';
import { ROLE_META } from './role-meta';
import { useMessengerPages } from '@/components/messenger/use-messenger-pages';
import { channelCount, MemberChannelsDialog, type MemberChannelList } from './member-channels-dialog';
import type { RoleView } from './roles/role-model';
import { MemberLoginPhoneDialog } from './member-login-phone-dialog';
import { smsCodesUiEnabled } from '@/lib/auth/mfa-sms-config';
import { whatsappCodesUiEnabled } from '@/lib/auth/mfa-whatsapp-config';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useInstagramAccounts } from '@/components/instagram/use-instagram-accounts';

interface Member {
  user_id: string;
  full_name: string;
  email: string | null;
  avatar_url: string | null;
  role: AccountRole;
  joined_at: string | null;
  /** Admins only: customers' numbers are masked for this member. */
  mask_phone_numbers?: boolean;
  /** Admins only: the member's channel list, null for every channel. */
  channels?: MemberChannelList;
  /** v3.2-a: the member's custom role; `role` is then the standing role (agent or viewer). */
  custom_role?: { id: string; name: string; base_role: 'admin' | 'agent' | 'viewer' } | null;
}

interface Invitation {
  id: string;
  role: 'admin' | 'agent' | 'viewer';
  label: string | null;
  created_at: string;
  expires_at: string;
}

// These roles are translated via `useTranslations("Settings.roles")` where they are used.
const EDITABLE_ROLES: { value: AccountRole }[] = [
  { value: 'admin' },
  { value: 'agent' },
  { value: 'viewer' },
];

// Per-role chip metadata (icon / label / colour) lives in the shared
// ROLE_META module so this roster and the Overview identity chip can't
// drift. The colour scale runs amber (owner — scarce, immutable) →
// primary (admin) → muted (agent / viewer).

function fmtExpiresIn(iso: string, t: (key: string, values?: Record<string, string | number>) => string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return t('expired');
  const days = Math.floor(ms / (24 * 60 * 60 * 1000));
  if (days >= 1) return t('expiresInDays', { days });
  const hours = Math.max(1, Math.floor(ms / (60 * 60 * 1000)));
  return t('expiresInHours', { hours });
}

/**
 * What the roster shows for a member and whether the signed-in admin may change them (v3.2-a). Only the owner changes,
 * limits or removes a member whose custom role is based on admin, as with an admin; the server refuses everyone else.
 */
export function memberRole(member: Pick<Member, 'role' | 'custom_role'>, actor: AccountRole | null) {
  const custom = member.custom_role ?? null;
  return { custom, base: custom?.base_role ?? member.role, ownerOnly: custom?.base_role === 'admin' && actor !== 'owner' };
}

/** `inviteOpen` is owned by TeamSection, whose page head holds the Add member button. `customRolesOn`: the server offers custom roles. */
export function MembersTab({ customRolesOn = false, inviteOpen, onInviteOpenChange }: { customRolesOn?: boolean; inviteOpen: boolean; onInviteOpenChange: (open: boolean) => void }) {
  const t = useTranslations('Settings.members');
  const tRoles = useTranslations('Settings.roles');
  const tTeam = useTranslations('SettingsRedesign.team');
  const { user, canManageMembers, accountRole } = useAuth();
  const { formatWith } = useWorkspaceTime();
  const fmtDate = (iso: string) => formatWith(iso, { year: 'numeric', month: 'short', day: 'numeric' });
  const { getPresence, getRow, now } = usePresence();
  // v3.0-d: Busy, and an admin setting a member's status, while the server offers them.
  const statusV2 = useStatusV2Available();

  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  // A03 (202): whether an invite can also go out by email; absent while INVITE_EMAIL_ENABLED is off.
  const [inviteByEmail, setInviteByEmail] = useState(false);
  const [loading, setLoading] = useState(true);

  const confirm = useConfirm();
  const [pendingMemberAction, setPendingMemberAction] = useState<string | null>(
    null,
  );
  // Per-channel team access: offered once the workspace has two or more channels.
  const tChannels = useTranslations('Settings.members.channels');
  const { numbers } = useWhatsAppNumbers();
  const instagramAccounts = useInstagramAccounts();
  const messengerPages = useMessengerPages();
  const hasChannelChoice = numbers.length + instagramAccounts.length + messengerPages.length >= 2;
  const [channelsMember, setChannelsMember] = useState<Member | null>(null);
  // v1.4-r, v2.3-c: the number for sign-in codes on WhatsApp or by SMS.
  const tLoginPhone = useTranslations('Settings.members.loginPhone');
  const [phoneMember, setPhoneMember] = useState<Member | null>(null);
  // v3.2-b: the workspace's own roles this person may give (one based on admin is the owner's to give).
  const router = useRouter();
  const [customRoles, setCustomRoles] = useState<RoleView[]>([]);
  const loadCustomRoles = useCallback(async () => {
    if (!customRolesOn || !canManageMembers) return;
    const res = await authFetch('/api/account/roles', { cache: 'no-store' }).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as { roles?: RoleView[] } | null) : null;
    if (!body?.roles) {
      toast.error(t('customRolesFailed'));
      return;
    }
    setCustomRoles(body.roles.filter((role) => role.can_edit));
  }, [customRolesOn, canManageMembers, t]);

  const loadEverything = useCallback(async () => {
    try {
      const [mres, ires] = await Promise.all([
        authFetch('/api/account/members', { cache: 'no-store' }),
        canManageMembers
          ? authFetch('/api/account/invitations', { cache: 'no-store' })
          : Promise.resolve(null),
      ]);

      if (!mres.ok) {
        const payload = await mres.json().catch(() => ({}));
        toast.error(payload.error || t('loadFailed'));
        return;
      }
      const mdata = (await mres.json()) as { members: Member[] };
      setMembers(mdata.members);

      if (ires) {
        if (!ires.ok) {
          const payload = await ires.json().catch(() => ({}));
          toast.error(payload.error || t('loadInvitationsFailed'));
          return;
        }
        const idata = (await ires.json()) as { invitations: Invitation[]; email_available?: boolean };
        setInvitations(idata.invitations);
        setInviteByEmail(idata.email_available === true);
      } else {
        setInvitations([]);
      }
    } catch (err) {
      console.error('[MembersTab] load error:', err);
      toast.error(t('networkError'));
    } finally {
      setLoading(false);
    }
  }, [canManageMembers, t]);

  useEffect(() => {
    void loadEverything();
  }, [loadEverything]);
  useEffect(() => {
    void loadCustomRoles();
  }, [loadCustomRoles]);

  /** Stays until it is closed: the member's API keys are the one thing the new role does not limit. */
  function warnAboutKeys(name: string, count: unknown) {
    if (typeof count !== 'number' || count < 1) return;
    toast.warning(t('keysKeepWorking', { name, count }), {
      duration: Infinity,
      closeButton: true,
      action: { label: t('openApiKeys'), onClick: () => router.push('/settings?tab=api') },
    });
  }

  async function handleRoleChange(member: Member, nextRole: AccountRole) {
    // A plain role also ends a custom one, so the same standing role is a change then.
    if (member.role === nextRole && !member.custom_role) return;
    // Optimistic update — flip the dropdown immediately so the UI
    // feels snappy. If the server PATCH fails we revert below so
    // the dropdown doesn't lie about the persisted state.
    setPendingMemberAction(member.user_id);
    setMembers((prev) =>
      prev.map((m) =>
        m.user_id === member.user_id ? { ...m, role: nextRole, custom_role: null } : m,
      ),
    );
    try {
      const res = await authFetch(`/api/account/members/${member.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: nextRole }),
      });
      if (!res.ok) {
        // Revert the optimistic flip. The toast on its own wasn't
        // enough — the dropdown was left showing the new role
        // forever, so the next interaction operated on a wrong
        // baseline (re-trying the same change would no-op via the
        // `member.role === nextRole` guard at the top).
        setMembers((prev) =>
          prev.map((m) =>
            m.user_id === member.user_id ? { ...m, role: member.role, custom_role: member.custom_role } : m,
          ),
        );
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('updateRoleFailed'));
        return;
      }
      const name = member.full_name || t('unnamed');
      toast.success(t('updatedToast', { name, role: tRoles(nextRole) }));
      const saved = await res.json().catch(() => null);
      warnAboutKeys(name, saved?.active_api_keys);
    } catch (err) {
      // Same revert on network failure.
      setMembers((prev) =>
        prev.map((m) =>
          m.user_id === member.user_id ? { ...m, role: member.role, custom_role: member.custom_role } : m,
        ),
      );
      console.error('[MembersTab] role change error:', err);
      toast.error(t('networkError'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  /** v3.2-b: gives a custom role. The answer has the member's standing role and how many API keys they made. */
  async function handleCustomRole(member: Member, next: RoleView) {
    if (member.custom_role?.id === next.id) return;
    const name = member.full_name || t('unnamed');
    setPendingMemberAction(member.user_id);
    try {
      const res = await authFetch(`/api/account/members/${member.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ custom_role_id: next.id }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(typeof payload.error === 'string' ? payload.error : t('updateRoleFailed'));
        // The role may have been changed or deleted meanwhile.
        void loadCustomRoles();
        return;
      }
      setMembers((prev) =>
        prev.map((m) =>
          m.user_id === member.user_id
            ? { ...m, role: payload.role ?? m.role, custom_role: { id: next.id, name: next.name, base_role: next.base_role } }
            : m,
        ),
      );
      toast.success(t('updatedToast', { name, role: next.name }));
      warnAboutKeys(name, payload.active_api_keys);
    } catch (err) {
      console.error('[MembersTab] custom role error:', err);
      toast.error(t('networkError'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleMaskChange(member: Member, mask: boolean) {
    setPendingMemberAction(member.user_id);
    try {
      const res = await authFetch(`/api/account/members/${member.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mask_phone_numbers: mask }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('maskFailed'));
        return;
      }
      setMembers((prev) =>
        prev.map((m) =>
          m.user_id === member.user_id ? { ...m, mask_phone_numbers: mask } : m,
        ),
      );
      toast.success(
        t(mask ? 'maskedToast' : 'unmaskedToast', {
          name: member.full_name || t('unnamed'),
        }),
      );
    } catch (err) {
      console.error('[MembersTab] mask change error:', err);
      toast.error(t('networkError'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  /** v3.0-d: an admin sets a member's status; the dot follows when their row's live update lands. */
  async function handleStatusChange(member: Member, status: ManualStatus) {
    setPendingMemberAction(member.user_id);
    try {
      const res = await authFetch('/api/presence/status/member', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: member.user_id, status }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('statusFailed'));
        return;
      }
      if (member.user_id === user?.id) void refreshManualAway();
      toast.success(t('statusSaved', { name: member.full_name || t('unnamed') }));
    } catch (err) {
      console.error('[MembersTab] status change error:', err);
      toast.error(t('networkError'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleRemove(removingMember: Member) {
    const ok = await confirm({
      title: t('removeDialogTitle'),
      body: t.rich('removeDialogDesc', {
        name: removingMember.full_name || t('unnamed'),
        bold: (chunks: React.ReactNode) => <strong>{chunks}</strong>,
      }),
      confirmLabel: t('removeBtn'),
      cancelLabel: t('cancel'),
      destructive: true,
    });
    if (!ok) return;
    setPendingMemberAction(removingMember.user_id);
    try {
      const res = await authFetch(
        `/api/account/members/${removingMember.user_id}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('removeFailed'));
        return;
      }
      toast.success(t('removedToast', { name: removingMember.full_name || t('unnamed') }));
      setMembers((prev) =>
        prev.filter((m) => m.user_id !== removingMember.user_id),
      );
    } catch (err) {
      console.error('[MembersTab] remove error:', err);
      toast.error(t('networkError'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleRevoke(invite: Invitation) {
    try {
      const res = await authFetch(`/api/account/invitations/${invite.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('revokeFailed'));
        return;
      }
      toast.success(t('revokedToast'));
      setInvitations((prev) => prev.filter((i) => i.id !== invite.id));
    } catch (err) {
      console.error('[MembersTab] revoke error:', err);
      toast.error(t('networkError'));
    }
  }

  if (loading) {
    return (
      <SettingsLoading rows={5} />
    );
  }

  const presenceCounts = summarize(members.map((m) => getPresence(m.user_id)));

  return (
    <section data-support-area="settings.team.members" className="animate-in fade-in-50 space-y-6 duration-200">
      {/* The page title and Add member sit above the tabs (TeamSection); the count is on the Members tab. */}
      {/* Roster: one section card; who is online sits under its title.
          Live: updates without a full refresh as heartbeats land. */}
      <div>
        <h3 className="sr-only">{tTeam('members')}</h3>
        {members.length > 0 ? (
          <p className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-4 text-[13px] text-muted-foreground">
            {(['online', 'busy', 'away', 'offline'] as const).filter((status) => status !== 'busy' || presenceCounts.busy > 0).map((status) => (
              <span key={status} className="inline-flex items-center gap-1.5">
                <PresenceDot status={status} />
                {status === 'busy' ? t('busyCount', { count: presenceCounts.busy }) : <>{presenceCounts[status]} {t(status)}</>}
              </span>
            ))}
          </p>
        ) : null}
      <SettingsGroup>
          <ul className={SETTINGS_ROW_HAIRLINE}>
            {members.map((member) => {
              const { custom, base, ownerOnly } = memberRole(member, accountRole);
              const roleMeta = ROLE_META[base];
              const roleName = custom?.name ?? tRoles(member.role);
              const RoleIcon = roleMeta.icon;
              const isSelf = member.user_id === user?.id;
              const isOwnerRow = member.role === 'owner';
              const isBusy = pendingMemberAction === member.user_id;
              const presence = getPresence(member.user_id);
              const presenceRow = getRow(member.user_id);
              const presenceText = presenceLabel(
                presence,
                presenceRow?.last_seen_at ?? null,
                now,
              );

              return (
                <li
                  key={member.user_id}
                  // Mobile: stack identity (avatar+name+email) above the
                  // role/remove actions so the role dropdown's fixed
                  // 128px width doesn't force the name into a 50-pixel
                  // truncation. Desktop (sm+): everything inline as
                  // before.
                  className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-muted/40 sm:flex-row sm:items-center sm:gap-4`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Avatar className="size-11 shrink-0">
                            {member.avatar_url ? (
                              <AvatarImage
                                src={member.avatar_url}
                                alt={member.full_name || t('memberAlt')}
                              />
                            ) : null}
                            <AvatarFallback className="bg-primary/10 text-base font-semibold text-primary">
                              {(member.full_name || member.email || 'U')
                                .charAt(0)
                                .toUpperCase()}
                            </AvatarFallback>
                            {/* role+label so screen readers announce
                                presence — the hover tooltip alone isn't
                                reachable by keyboard/AT on a non-focusable
                                avatar. */}
                            <AvatarBadge
                              role="img"
                              aria-label={presenceText}
                              className={PRESENCE_DOT_CLASS[presence]}
                            />
                          </Avatar>
                        }
                      />
                      <TooltipContent>{presenceText}</TooltipContent>
                    </Tooltip>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {member.full_name || t('unnamed')}
                        </span>
                        {isSelf && (
                          <Badge className="border-transparent bg-muted text-muted-foreground text-xs font-medium">
                            {t('you')}
                          </Badge>
                        )}
                        {(() => {
                          // Limited to some channels (agents and viewers only); "No channels" stands out.
                          if (member.role !== 'agent' && member.role !== 'viewer') return null;
                          const count = channelCount(member.channels ?? null, numbers, instagramAccounts, messengerPages);
                          if (count === null) return null;
                          return (
                            <Badge className={`border-transparent text-xs font-medium ${count === 0 ? 'bg-destructive/10 text-red-700 dark:text-destructive' : 'bg-muted text-muted-foreground'}`}>
                              {count === 0 ? tChannels('badgeNone') : tChannels('badge', { count })}
                            </Badge>
                          );
                        })()}
                      </div>
                      {member.email && (
                        <p className="truncate text-xs text-muted-foreground">
                          {member.email}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Joined date stays desktop-only. The mobile row's
                      vertical density makes the joined date noise. */}
                  <div className="hidden sm:block text-right text-xs text-muted-foreground">
                    {member.joined_at && t('joined', { date: fmtDate(member.joined_at) })}
                  </div>

                  {/* Actions cluster. On mobile this is its own row
                      below the identity block; on desktop it sits
                      inline. Items align to the start on mobile so the
                      role dropdown lines up under the avatar. */}
                  <div className="flex items-center gap-2 sm:gap-3">
                    {/* Role display / editor. Inline Select is admin+
                        only AND not allowed on the owner row (owner
                        changes go through transfer, which lands later). */}
                    {canManageMembers && !isOwnerRow && !isSelf && !ownerOnly ? (
                      <Select
                        // Picking a plain role ends a custom one; a custom role that is not in the list leaves nothing chosen.
                        value={!custom ? member.role : customRoles.some((r) => r.id === custom.id) ? custom.id : null}
                        onValueChange={(v) => {
                          // Base UI Select can emit null on clear. We
                          // don't expose a clear affordance, so the
                          // guard is defensive — but the typed
                          // signature requires it.
                          if (!v) return;
                          const own = customRoles.find((r) => r.id === v);
                          void (own ? handleCustomRole(member, own) : handleRoleChange(member, v as AccountRole));
                        }}
                      >
                        <SelectTrigger
                          className="w-32 rounded-full border-border bg-muted text-foreground"
                          title={custom?.name}
                          disabled={isBusy}
                        >
                          <SelectValue><span className="truncate">{roleName}</span></SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {EDITABLE_ROLES.map((r) => (
                            <SelectItem key={r.value} value={r.value}>
                              {tRoles(r.value)}
                            </SelectItem>
                          ))}
                          {customRoles.length > 0 && (
                            <SelectGroup>
                              <SelectLabel>{t('customRoles')}</SelectLabel>
                              {customRoles.map((r) => (
                                <SelectItem key={r.id} value={r.id}>
                                  {r.name}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          )}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span
                        title={custom?.name}
                        className={`inline-flex max-w-48 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${roleMeta.className}`}
                      >
                        <RoleIcon className="size-3.5 shrink-0" />
                        <span className="truncate">{roleName}</span>
                      </span>
                    )}

                    {/* Phone masking (agents and viewers only; owners and admins
                        always see full numbers, the server enforces the
                        mask) and Remove (never the owner or yourself) sit
                        in the row's more menu. Admin+ only. */}
                    {canManageMembers && (
                      <SettingsMoreMenu
                        label={t('memberActions', { name: member.full_name || t('unnamed') })}
                        actions={[
                          {
                            label: member.mask_phone_numbers ? t('maskMenuOn') : t('maskMenuOff'),
                            icon: member.mask_phone_numbers ? Eye : EyeOff,
                            disabled: isBusy,
                            hidden: ownerOnly || (member.role !== 'agent' && member.role !== 'viewer'),
                            onSelect: () => handleMaskChange(member, member.mask_phone_numbers !== true),
                          },
                          {
                            label: tChannels('menu'),
                            icon: Radio,
                            disabled: isBusy,
                            hidden: ownerOnly || !hasChannelChoice || (member.role !== 'agent' && member.role !== 'viewer'),
                            onSelect: () => setChannelsMember(member),
                          },
                          {
                            label: tLoginPhone('menu'),
                            icon: Phone,
                            disabled: isBusy,
                            // An owner sets anyone's and their own; an admin only an agent's or a viewer's.
                            hidden: ownerOnly || !(whatsappCodesUiEnabled() || smsCodesUiEnabled()) || (accountRole !== 'owner' && member.role !== 'agent' && member.role !== 'viewer'),
                            onSelect: () => setPhoneMember(member),
                          },
                          ...([
                            ['available', 'setAvailable', CircleCheck],
                            ['busy', 'setBusy', CircleMinus],
                            ['away', 'setAway', Clock],
                          ] as const).map(([status, key, icon]) => ({
                            label: t(key),
                            icon,
                            disabled: isBusy,
                            hidden: !statusV2,
                            onSelect: () => void handleStatusChange(member, status),
                          })),
                          {
                            label: t('removeBtn'),
                            icon: Trash2,
                            destructive: true,
                            disabled: isBusy,
                            hidden: isOwnerRow || isSelf || ownerOnly,
                            onSelect: () => void handleRemove(member),
                          },
                        ]}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
      </SettingsGroup>
      </div>

      {/* Pending invitations — admin+ only. The footer states that links
          can't be re-sent, so the missing "copy link again" doesn't read as a bug. */}
      <RequireRole min="admin">
        {invitations.length === 0 ? (
          <SettingsGroup icon={Mail} title={t('pendingInvitations')} footer={t('noPendingTitle')} />
        ) : (
          <SettingsGroup icon={Mail} title={`${t('pendingInvitations')} · ${invitations.length}`} footer={t('inviteHint')}>
            <ul className={SETTINGS_ROW_HAIRLINE}>
              {invitations.map((inv) => {
                const inviteRoleMeta = ROLE_META[inv.role];
                const InviteRoleIcon = inviteRoleMeta.icon;
                return (
                  <li key={inv.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {inv.label || t('untitledInvite')}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${inviteRoleMeta.className}`}
                        >
                          <InviteRoleIcon className="size-3" />
                          {tRoles(inv.role)}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('created', { date: fmtDate(inv.created_at) })} · {fmtExpiresIn(inv.expires_at, t)}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleRevoke(inv)}
                      className="min-h-11 text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-8"
                    >
                      <MailX className="size-4" />
                      {t('revoke')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </SettingsGroup>
        )}
      </RequireRole>

      {channelsMember && (
        <MemberChannelsDialog
          open
          onOpenChange={(open) => { if (!open) setChannelsMember(null); }}
          member={{
            user_id: channelsMember.user_id,
            name: channelsMember.full_name || t('unnamed'),
            channels: channelsMember.channels ?? null,
          }}
          numbers={numbers}
          accounts={instagramAccounts}
          pages={messengerPages}
          onSaved={(channels) =>
            setMembers((prev) => prev.map((m) => (m.user_id === channelsMember.user_id ? { ...m, channels } : m)))
          }
        />
      )}

      {phoneMember && (
        <MemberLoginPhoneDialog
          member={{ user_id: phoneMember.user_id, name: phoneMember.full_name || t('unnamed') }}
          onClose={() => setPhoneMember(null)}
        />
      )}

      <InviteMemberDialog
        open={inviteOpen}
        onOpenChange={onInviteOpenChange}
        onCreated={loadEverything}
        emailAvailable={inviteByEmail}
      />

    </section>
  );
}

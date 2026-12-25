// ============================================================
// GET /api/account/members
//
// Lists every member of the caller's account. Any member can call
// it (the Members tab is shown to admins+, but agents/viewers see
// a read-only roster too).
//
// Field visibility
//   Sensitive fields (email) are returned only when the caller is
//   admin+. Agents and viewers see name + avatar + role + joined
//   date only. This mirrors the design decision from the planning
//   phase: "agent/viewer sees names only". Admins also get each
//   member's mask_phone_numbers flag and channel list (`channels`,
//   null = every channel; per-channel team access). A member with a
//   custom role (v3.2-a) has `custom_role` { id, name, base_role },
//   for everyone; `role` is then the standing role (agent or viewer).
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { canManageMembers, isAccountRole } from "@/lib/auth/roles";
import type { AccountMember } from "@/types";
import { getT } from "@/lib/i18n/translate";
import { withTenant } from "@/lib/db/tenant";
import { listMemberChannels } from "@/lib/inbox/channel-access";

const t = getT("Api");

interface ProfileRow {
  user_id: string;
  full_name: string | null;
  email: string | null;
  avatar_url: string | null;
  account_role: string;
  created_at: string;
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    // RLS on profiles allows reading any row whose account matches
    // the caller's, so this query is naturally account-scoped.
    const { data, error } = await ctx.db
      .from("profiles")
      .select("user_id, full_name, email, avatar_url, account_role, created_at")
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: true });

    if (error) {
      console.error("[GET /api/account/members] fetch error:", error);
      return NextResponse.json(
        { error: t('account.members.loadFailed') },
        { status: 500 },
      );
    }

    const canSeeEmails = canManageMembers(ctx.role);
    // Admins manage per-member phone masking; others never see the flags.
    // Admins also see each member's channel list (per-channel team access).
    const { adminView, customRoles } = await withTenant(ctx, async (tx) => ({
      adminView: canSeeEmails
        ? {
            masked: new Set(
              (await tx.$queryRaw<{ user_id: string }[]>`
                SELECT user_id::text AS user_id FROM account_memberships
                WHERE account_id=${ctx.accountId}::uuid AND mask_phone_numbers`).map((row) => row.user_id),
            ),
            channels: await listMemberChannels(tx, ctx.accountId),
          }
        : null,
      customRoles: new Map(
        (await tx.$queryRaw<(NonNullable<AccountMember["custom_role"]> & { user_id: string })[]>`
          SELECT m.user_id::text AS user_id, r.id::text AS id, r.name, r.base_role
          FROM account_memberships m JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
          WHERE m.account_id=${ctx.accountId}::uuid`).map(({ user_id, ...role }) => [user_id, role]),
      ),
    }));
    const masked = adminView?.masked ?? null;

    const members: AccountMember[] = (data as ProfileRow[]).flatMap((row) => {
      // Defensive: the DB enum should never let an unknown role
      // through, but if a migration ever broadens the enum without
      // updating TS, skip the row rather than crash the page.
      if (!isAccountRole(row.account_role)) return [];
      return [
        {
          user_id: row.user_id,
          full_name: row.full_name ?? "",
          email: canSeeEmails ? row.email : null,
          avatar_url: row.avatar_url,
          role: row.account_role,
          joined_at: row.created_at,
          custom_role: customRoles.get(row.user_id) ?? null,
          ...(masked ? { mask_phone_numbers: masked.has(row.user_id) } : {}),
          ...(adminView ? { channels: adminView.channels.get(row.user_id.toLowerCase()) ?? null } : {}),
        },
      ];
    });

    return NextResponse.json({ members });
  } catch (err) {
    return toErrorResponse(err);
  }
}

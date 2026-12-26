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

interface MemberRow {
  user_id: string;
  full_name: string | null;
  email: string | null;
  avatar_url: string | null;
  account_role: string;
  created_at: Date | null;
  mask_phone_numbers: boolean;
  custom_role: NonNullable<AccountMember["custom_role"]> | null;
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const canSeeEmails = canManageMembers(ctx.role);
    // One transaction and one query for everybody; only an admin's answer needs a second one (the channel lists).
    const loaded = await withTenant(ctx, async (tx) => ({
      rows: await tx.$queryRaw<MemberRow[]>`
        SELECT p.user_id::text AS user_id, p.full_name, p.email, p.avatar_url, p.created_at, m.role AS account_role, m.mask_phone_numbers,
          CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('id', r.id::text, 'name', r.name, 'base_role', r.base_role) END AS custom_role
        FROM account_memberships m JOIN profiles p ON p.user_id=m.user_id
        LEFT JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
        WHERE m.account_id=${ctx.accountId}::uuid ORDER BY p.created_at ASC`,
      // Admins manage per-member phone masking and see each member's channel list (per-channel team access).
      channels: canSeeEmails ? await listMemberChannels(tx, ctx.accountId) : null,
    })).catch((error) => {
      console.error("[GET /api/account/members] fetch error:", error);
      return null;
    });
    if (!loaded) return NextResponse.json({ error: t('account.members.loadFailed') }, { status: 500 });
    const { rows, channels } = loaded;

    const members: AccountMember[] = rows.flatMap((row) => {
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
          joined_at: row.created_at?.toISOString() ?? null,
          custom_role: row.custom_role,
          ...(channels ? { mask_phone_numbers: row.mask_phone_numbers, channels: channels.get(row.user_id.toLowerCase()) ?? null } : {}),
        },
      ];
    });

    return NextResponse.json({ members });
  } catch (err) {
    return toErrorResponse(err);
  }
}

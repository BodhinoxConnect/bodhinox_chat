// ============================================================
// /api/account/members/[id] (the segment is [id] so capacity/ can sit beside it; it names the member's user id)
//
//   PATCH  — change a member's role and/or phone masking.   Admin+.
//            Body { role?, mask_phone_numbers? }; at least one. A role answers { ok: true, active_api_keys }.
//            mask_phone_numbers: true hides customers' full numbers
//            from an agent or viewer everywhere the browser reads
//            them (src/lib/inbox/masking-apply.ts); owners and admins
//            can't be masked (400). Unknown member: 404.
//            Or { custom_role_id } alone (v3.2-a, 404 while CUSTOM_ROLES_ENABLED is off): gives the member a custom role
//            and ends their sessions. 200 { ok: true, custom_role_id, role (the standing role), active_api_keys: how many
//            active keys the member made; those keep their own scopes }. 404 role_not_found. A plain role ends a custom
//            one, also while the switch is off.
//   DELETE — remove a member.          Admin+.
//   Only the owner gives a role based on admin, or changes, masks or removes a member who has one: 403 owner_only.
//
// Both delegate to SECURITY DEFINER RPCs from migration 018:
//   - set_member_role(p_user_id, p_new_role)
//   - remove_account_member(p_user_id)
//
// The RPCs do the *real* authorisation work — caller must be
// admin+, target must be in caller's account, target can't be the
// owner, can't be self. The TS layer here only forwards the call
// and maps Postgres SQLSTATEs back to HTTP statuses.
// ============================================================

import { NextResponse } from 'next/server';
import type { DataError } from '@/lib/data/types';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { customRolesEnabled, hasAdminCustomRole } from '@/lib/auth/custom-roles';
import { isAccountRole } from '@/lib/auth/roles';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { withTenant, type TenantContext } from '@/lib/db/tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const t = getT('Api');

// Map known SQLSTATEs from the RPCs (see migration 018) onto HTTP
// statuses. The `error.code` field is the SQLSTATE; the `message`
// is the human-readable RAISE message we put in the migration.
const ownerOnly = () =>
  NextResponse.json({ error: t('account.members.ownerOnly'), code: 'owner_only' }, { status: 403 });
const roleNotFound = () =>
  NextResponse.json({ error: t('account.members.customRoleNotFound'), code: 'role_not_found' }, { status: 404 });

function rpcErrorToResponse(err: DataError): NextResponse {
  if (err.code === 'owner_only') return ownerOnly();
  if (err.code === 'role_not_found') return roleNotFound();
  if (err.code === '42501') {
    return NextResponse.json({ error: err.message }, { status: 403 });
  }
  // P0002: the target is not a member of this workspace (another workspace's member included).
  if (err.code === 'P0002') {
    return NextResponse.json({ error: err.message }, { status: 404 });
  }
  if (err.code === '22023') {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
  console.error('[members route] unexpected RPC error:', err);
  return NextResponse.json(
    { error: t('account.members.updateFailed') },
    { status: 500 }
  );
}

/** The member's standing role and how many active API keys they made. */
/** Read after the change is saved: undefined when it fails, so a saved change never answers with an error. */
const roleAndKeys = async (ctx: TenantContext, userId: string) => (await withTenant(ctx, (tx) => tx.$queryRaw<{ role: string; keys: number }[]>`
  SELECT m.role::text AS role, (SELECT count(*)::int FROM api_keys k WHERE k.account_id=m.account_id AND k.created_by=m.user_id
    AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>now())) AS keys
  FROM account_memberships m WHERE m.account_id=${ctx.accountId}::uuid AND m.user_id=${userId}::uuid`).catch(() => []))[0];

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('admin');

    const limit = await checkRateLimit(
      `admin:memberRole:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id: userId } = await params;

    const body = (await request.json().catch(() => null)) as {
      role?: unknown;
      mask_phone_numbers?: unknown;
      custom_role_id?: unknown;
    } | null;
    const role = body?.role;
    const customRoleId = body?.custom_role_id;
    const mask = body?.mask_phone_numbers;

    if (mask !== undefined && typeof mask !== 'boolean') {
      return NextResponse.json(
        { error: t('account.members.maskInvalid') },
        { status: 400 }
      );
    }
    if ([role, mask, customRoleId].filter((value) => value !== undefined).length > 1) {
      return NextResponse.json(
        { error: t('account.members.oneChange') },
        { status: 400 }
      );
    }
    if (mask !== undefined) {
      if (!UUID.test(userId)) {
        return NextResponse.json(
          { error: t('account.members.notFound') },
          { status: 404 }
        );
      }
      // RLS (admin_mask_update) also refuses masking an owner or admin.
      const outcome = await withTenant(ctx, async (tx) => {
        const rows = await tx.$queryRaw<{ role: string }[]>`
          SELECT role::text AS role FROM account_memberships
          WHERE account_id=${ctx.accountId}::uuid AND user_id=${userId}::uuid`;
        if (!rows[0]) return 'missing' as const;
        if (mask && !['agent', 'viewer'].includes(rows[0].role))
          return 'privileged' as const;
        if (ctx.role !== 'owner' && (await hasAdminCustomRole(tx, ctx.accountId, userId)))
          return 'ownerOnly' as const;
        await tx.$executeRaw`
          UPDATE account_memberships SET mask_phone_numbers=${mask}
          WHERE account_id=${ctx.accountId}::uuid AND user_id=${userId}::uuid`;
        return 'ok' as const;
      });
      if (outcome === 'missing')
        return NextResponse.json(
          { error: t('account.members.notFound') },
          { status: 404 }
        );
      if (outcome === 'privileged')
        return NextResponse.json(
          { error: t('account.members.maskPrivileged') },
          { status: 400 }
        );
      if (outcome === 'ownerOnly') return ownerOnly();
      return NextResponse.json({ ok: true, mask_phone_numbers: mask });
    }
    if (customRoleId !== undefined) {
      if (!customRolesEnabled() || typeof customRoleId !== 'string') return roleNotFound();
      const { error } = await ctx.db.rpc('set_member_role', {
        p_user_id: userId,
        p_custom_role_id: customRoleId,
      });
      if (error) return rpcErrorToResponse(error);
      const given = await roleAndKeys(ctx, userId);
      return NextResponse.json({
        ok: true, custom_role_id: customRoleId, role: given?.role ?? null, active_api_keys: given?.keys ?? 0,
      });
    }

    if (!isAccountRole(role)) {
      return NextResponse.json(
        { error: t('account.members.roleInvalid') },
        { status: 400 }
      );
    }

    // The RPC blocks promotion to / demotion from owner, but
    // surface the friendlier 400 before crossing the wire too.
    if (role === 'owner') {
      return NextResponse.json(
        {
          error: t('account.members.useTransferOwnership'),
        },
        { status: 400 }
      );
    }

    const { error } = await ctx.db.rpc('set_member_role', {
      p_user_id: userId,
      p_new_role: role,
    });

    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true, active_api_keys: (await roleAndKeys(ctx, userId))?.keys ?? 0 });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('admin');

    const limit = await checkRateLimit(
      `admin:memberRemove:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id: userId } = await params;

    const { data, error } = await ctx.db.rpc('remove_account_member', {
      p_user_id: userId,
    });

    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true, newPersonalAccountId: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

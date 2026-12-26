// Platform console roles and what each may do. Pure: the server enforces it in
// requirePlatformAdmin (403 'platform_forbidden'), the console uses it to hide
// pages and buttons. PLATFORM_ADMIN_EMAILS owners are always super_admin.

export const PLATFORM_ROLES = ['super_admin', 'billing', 'support'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/**
 * read: Overview, Subscribers, workspace detail, Audit. subscriptions: manual subscription changes.
 * plans: plan catalogue, preview, publish, move, prices and rate cards. billing: reconciliation and
 * provider refetch, and the price, usage and calling balances of AI phone calls. lifecycle: suspend / reactivate. health: Health and job requeue. support:
 * support access requests and diagnostics. team: platform staff. demo: the demo workspace.
 * delete_workspace: permanently delete a workspace (super_admin only). entitlements: per-workspace
 * feature and limit overrides (super_admin only). announcements: the app-wide announcement banner
 * (create, end early, list; super_admin only). ai_settings: the platform's own AI keys and models, AI prices and the
 * daily AI cost alert (super_admin only). ai_usage: read AI usage and cost, prices and the cost alert,
 * and export them (super_admin and billing; read-only for billing). voice_lines: requests for phone numbers, their steps and the link to the
 * phone company (super_admin and support). voice_declaration: record or withdraw a line's declaration for outgoing calls (super_admin only; the
 * database checks it again).
 */
export const PLATFORM_PERMISSIONS = ['read', 'subscriptions', 'plans', 'billing', 'lifecycle', 'health', 'support', 'team', 'demo', 'delete_workspace',
  'entitlements', 'announcements', 'ai_settings', 'ai_usage', 'voice_lines', 'voice_declaration'] as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

const GRANTS: Record<PlatformRole, readonly PlatformPermission[]> = {
  super_admin: PLATFORM_PERMISSIONS,
  billing: ['read', 'subscriptions', 'plans', 'billing', 'ai_usage'],
  support: ['read', 'lifecycle', 'health', 'support', 'voice_lines'],
};

export function isPlatformRole(value: unknown): value is PlatformRole {
  return typeof value === 'string' && (PLATFORM_ROLES as readonly string[]).includes(value);
}

export function platformCan(role: PlatformRole | null | undefined, permission: PlatformPermission): boolean {
  return !!role && GRANTS[role].includes(permission);
}

// The Khaga Support switch (plan §10.3). KHAGA_SUPPORT_ENABLED is off by default: every
// /api/support/* route answers 404 { code: 'support_disabled' } and the panel stays hidden.
// KHAGA_SUPPORT_ACCOUNTS (optional, comma-separated workspace ids) limits it to those workspaces
// while it is being tried out; empty means every workspace once the switch is on.

const ON = new Set(['true', '1', 'on']);

export function khagaSupportEnabled(accountId: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!ON.has((env.KHAGA_SUPPORT_ENABLED ?? '').trim().toLowerCase())) return false;
  const allow = (env.KHAGA_SUPPORT_ACCOUNTS ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  return !allow.length || allow.includes(accountId.toLowerCase());
}

/**
 * Test case ids on bug notes (testing-team tickets spec §2): only for the internal testing workspaces
 * listed in SUPPORT_TEST_CASE_ACCOUNTS (comma-separated ids). Empty or unset means off for everyone, and
 * Khaga Support itself must be on for the workspace. The account id comes from the live session.
 */
export function testCasesEnabled(accountId: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!khagaSupportEnabled(accountId, env)) return false;
  const allow = (env.SUPPORT_TEST_CASE_ACCOUNTS ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  return allow.includes(accountId.toLowerCase());
}

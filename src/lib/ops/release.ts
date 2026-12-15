/**
 * The deployed release Railway exposes (commit first, at most 200 characters), or null outside
 * Railway. No imports, so the error reporter can load it without the Prisma client.
 */
export function workerRelease(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.RAILWAY_GIT_COMMIT_SHA?.trim() || env.RAILWAY_DEPLOYMENT_ID?.trim() || null;
  return value ? value.slice(0, 200) : null;
}

// Inserts a workspace (accounts row) with its link name, inside the caller's identity-role
// transaction (signup's personal workspace, Google sign-up, "Create workspace"). A generated
// name retries with a suffix on a unique violation; a chosen one that is taken is refused.
// Each attempt runs under a savepoint so a collision does not abort the caller's transaction.

import { dataError } from '@/lib/data/errors';
import type { getAuthPrisma } from '@/lib/db/prisma';
import { slugWithSuffix, suggestWorkspaceSlug } from './slug';

type Tx = Pick<ReturnType<typeof getAuthPrisma>, '$executeRaw'>;

export class SlugTakenError extends Error {
  constructor() {
    super('slug_taken');
    this.name = 'SlugTakenError';
  }
}

/** Plain suffixes first (-2, -3), then random ones, so a popular name never loops for long. */
const ATTEMPTS = 8;
const randomSuffix = () => Math.floor(1000 + Math.random() * 9000);

export async function insertAccountWithSlug(
  tx: Tx,
  account: { id: string; name: string; ownerUserId: string; chosenSlug?: string },
): Promise<string> {
  const base = account.chosenSlug ?? suggestWorkspaceSlug(account.name);
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const slug = account.chosenSlug ? base : slugWithSuffix(base, attempt <= 3 ? attempt : randomSuffix());
    await tx.$executeRaw`SAVEPOINT account_slug`;
    try {
      await tx.$executeRaw`INSERT INTO accounts(id,name,owner_user_id,slug) VALUES(${account.id}::uuid,${account.name},${account.ownerUserId}::uuid,${slug})`;
      await tx.$executeRaw`RELEASE SAVEPOINT account_slug`;
      return slug;
    } catch (error) {
      if (dataError(error).code !== '23505') throw error;
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT account_slug`;
      if (account.chosenSlug) throw new SlugTakenError();
    }
  }
  throw new SlugTakenError();
}

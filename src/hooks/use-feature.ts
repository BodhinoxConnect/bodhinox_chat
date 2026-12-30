'use client';

import { useAuth } from '@/hooks/use-auth';
import { hasFeature } from '@/lib/auth/member-access';
import type { FeaturePermission } from '@/lib/auth/permissions';

/**
 * May the member's custom role use this feature (v3.2-a)? Beside `useCan`, for a button whose feature an owner can take
 * away by hand (export, refund, publish, submit). Always true for a member without a custom role: nothing changes there.
 */
export function useFeature(feature: FeaturePermission): boolean {
  return hasFeature(useAuth(), feature);
}

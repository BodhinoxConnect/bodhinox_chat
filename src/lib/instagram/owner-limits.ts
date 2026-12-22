// igp-b: the sending limits an admin sets per Instagram account, as pure functions (the settings card imports this file
// too). private-reply.ts does the counting. A limit only ever lowers sending.

/** Meta's documented limit is 750 private replies per hour per professional account; we stop short of it. */
export const PRIVATE_REPLY_HOURLY_GUARD = 700;

/** Lowest and highest value of each limit; the database checks (20270218500000_instagram_owner_limits) hold the same. */
export const OWNER_LIMIT_RANGES = {
  dmHourlyLimit: [1, PRIVATE_REPLY_HOURLY_GUARD],
  publicReplyHourlyLimit: [1, 700],
  publicReplyPostLimit: [1, 1000],
  publicReplyEveryN: [1, 100],
} as const;

export type OwnerLimitKey = keyof typeof OWNER_LIMIT_RANGES;
/** null = no limit of the owner's own. */
export type OwnerLimits = Record<OwnerLimitKey, number | null>;
export const OWNER_LIMIT_KEYS = Object.keys(OWNER_LIMIT_RANGES) as OwnerLimitKey[];

/** Comment DMs per hour that apply: the owner's number while the feature is on, never above the 700 guard. */
export function effectiveDmHourlyLimit(ownerLimit: number | null | undefined, on: boolean): number {
  const [lowest, highest] = OWNER_LIMIT_RANGES.dmHourlyLimit;
  return on && Number.isInteger(ownerLimit) && ownerLimit! >= lowest && ownerLimit! <= highest ? ownerLimit! : PRIVATE_REPLY_HOURLY_GUARD;
}

/** fix-d: automatic hides per hour and account. The database check (20270308400000) holds the same range. */
export const AUTO_HIDE_HOURLY_DEFAULT = 200;
export const AUTO_HIDE_HOURLY_RANGE = [1, 1000] as const;

/** Automatic hides per hour that apply: the stored number when it is in range, else the default. Never unlimited. */
export function effectiveAutoHideHourlyLimit(value: number | null | undefined): number {
  const [lowest, highest] = AUTO_HIDE_HOURLY_RANGE;
  return Number.isInteger(value) && value! >= lowest && value! <= highest ? value! : AUTO_HIDE_HOURLY_DEFAULT;
}

/**
 * Whether this comment is one of the 1 in N that get a public reply. Always the same answer for the same comment.
 * FNV-1a, then mixed so the low bits depend on all of them: pickPublicReply's hash, or FNV-1a alone, shares its lowest
 * bit with the variant choice and would tie the chosen comments to one reply variant.
 */
export function sampledIn(commentId: string, everyN: number | null | undefined): boolean {
  if (!everyN || everyN <= 1) return true;
  let h = 2166136261;
  for (let i = 0; i < commentId.length; i++) h = Math.imul(h ^ commentId.charCodeAt(i), 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) % everyN === 0;
}

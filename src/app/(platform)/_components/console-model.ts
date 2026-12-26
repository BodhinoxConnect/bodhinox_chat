// Pure helpers behind the console pages: which view and tab the URL asks for, how an owner row
// opens, and the staged entitlement overrides of the workspace page's "Plan and features" tab
// (what the admin changed locally, turned into the one PUT body the server expects).

import { BYTE_LIMITS, LIMITS } from '@/lib/billing/entitlements-catalogue';
import { TENANT_STATE_FILTERS, type PlatformEntitlements, type PlatformOwnerRow, type PlatformOwnerWorkspace, type TenantStateFilter } from '@/types/platform';

export const SUBSCRIBER_VIEWS = ['owners', 'workspaces'] as const;
export type SubscriberView = (typeof SUBSCRIBER_VIEWS)[number];
/** `?view=`; anything else is the default owner view. */
export const parseView = (value: string | null): SubscriberView => (value === 'workspaces' ? 'workspaces' : 'owners');

export const WORKSPACE_TABS = ['overview', 'plan', 'channels', 'usage', 'team', 'controls'] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];
/** `?tab=`; anything else is Overview. */
export const parseTab = (value: string | null): WorkspaceTab =>
  ((WORKSPACE_TABS as readonly string[]).includes(value ?? '') ? value as WorkspaceTab : 'overview');

/** `?state=` on the workspace list; an unknown value is ignored (no filter). */
export const parseStateFilter = (value: string | null): TenantStateFilter | '' =>
  ((TENANT_STATE_FILTERS as readonly string[]).includes(value ?? '') ? value as TenantStateFilter : '');

export const ACTIVITY_DAYS = [7, 30, 90] as const;

/** An owner with one workspace shows it inline; several start collapsed behind the owner row. */
export const ownerStartsOpen = (owner: Pick<PlatformOwnerRow, 'workspaces'>): boolean => owner.workspaces.length <= 1;
/** "Main" for the owner's oldest workspace, else "Additional". */
export const workspaceRank = (w: Pick<PlatformOwnerWorkspace, 'isMain'>): 'main' | 'additional' => (w.isMain ? 'main' : 'additional');

// ---------------------------------------------------------------- staged overrides

export const isByteLimit = (key: string) => (BYTE_LIMITS as readonly string[]).includes(key);
const MB = 1024 * 1024;
const GB = 1024 * MB;
export type ByteUnit = 'GB' | 'MB';

/** "1.5" GB -> 1610612736 bytes; null when not a non-negative number. */
export function toBytes(value: string, unit: ByteUnit): number | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const bytes = Math.round(Number(trimmed) * (unit === 'GB' ? GB : MB));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** Stored bytes as the editor shows them: whole GB when it divides, else MB. */
export function fromBytes(bytes: number): { value: string; unit: ByteUnit } {
  if (bytes > 0 && bytes % GB === 0) return { value: String(bytes / GB), unit: 'GB' };
  return { value: String(Math.round((bytes / MB) * 1000) / 1000), unit: 'MB' };
}

/** One limit's override in the editor: none (plan), unlimited, or a number (bytes limits with a unit). */
export interface LimitDraft {
  mode: 'none' | 'unlimited' | 'number';
  value: string;
  unit: ByteUnit;
}

export interface StagedOverrides {
  /** null = plan default, true = unlocked, false = locked. */
  features: Record<string, boolean | null>;
  limits: Record<string, LimitDraft>;
}

/** The editor's starting point: the stored override set, as the server returned it. */
export function stageFrom(view: PlatformEntitlements): StagedOverrides {
  return {
    features: Object.fromEntries(view.features.map((f) => [f.key, f.override])),
    limits: Object.fromEntries(view.limits.map((l) => {
      if (l.override === undefined) return [l.key, { mode: 'none', value: '', unit: 'GB' } satisfies LimitDraft];
      if (l.override === null) return [l.key, { mode: 'unlimited', value: '', unit: 'GB' } satisfies LimitDraft];
      const shown = isByteLimit(l.key) ? fromBytes(l.override) : { value: String(l.override), unit: 'GB' as const };
      return [l.key, { mode: 'number', ...shown } satisfies LimitDraft];
    })),
  };
}

/** One limit draft as the stored value: undefined = no override, null = unlimited; 'invalid' for a bad number. */
export function limitValue(key: string, draft: LimitDraft): number | null | undefined | 'invalid' {
  if (draft.mode === 'none') return undefined;
  if (draft.mode === 'unlimited') return null;
  if (isByteLimit(key)) return toBytes(draft.value, draft.unit) ?? 'invalid';
  const trimmed = draft.value.trim();
  const n = Number(trimmed);
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(n) ? n : 'invalid';
}

/** The whole override set for the PUT body, or null when a number is not valid. */
export function overrideSet(staged: StagedOverrides): { features: Record<string, boolean>; limits: Record<string, number | null> } | null {
  const features: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(staged.features)) if (value !== null) features[key] = value;
  const limits: Record<string, number | null> = {};
  for (const [key, draft] of Object.entries(staged.limits)) {
    const value = limitValue(key, draft);
    if (value === 'invalid') return null;
    if (value !== undefined) limits[key] = value;
  }
  return { features, limits };
}

/** The set the server holds now (an expired override still counts as stored). */
export function storedSet(view: PlatformEntitlements): { features: Record<string, boolean>; limits: Record<string, number | null> } {
  return {
    features: Object.fromEntries(view.features.filter((f) => f.override !== null).map((f) => [f.key, f.override as boolean])),
    limits: Object.fromEntries(view.limits.filter((l) => l.override !== undefined).map((l) => [l.key, l.override as number | null])),
  };
}

const sameSet = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && b[k] === v);

/** Keys whose staged value differs from the stored one (for the "changed" marks and the save button). */
export function changedKeys(view: PlatformEntitlements, staged: StagedOverrides): Set<string> {
  const stored = storedSet(view);
  const changed = new Set<string>();
  for (const f of view.features) if ((staged.features[f.key] ?? null) !== f.override) changed.add(f.key);
  for (const l of view.limits) {
    const draft = staged.limits[l.key];
    const value = draft ? limitValue(l.key, draft) : undefined;
    const before = Object.hasOwn(stored.limits, l.key) ? stored.limits[l.key] : undefined;
    if (value !== before) changed.add(l.key);
  }
  return changed;
}

/** Whether the staged set differs from the stored one. */
export function hasChanges(view: PlatformEntitlements, staged: StagedOverrides): boolean {
  const next = overrideSet(staged);
  if (!next) return true;
  const stored = storedSet(view);
  return !sameSet(next.features, stored.features) || !sameSet(next.limits, stored.limits);
}

export const REASON_MIN = 3;
export const REASON_MAX = 500;
export const reasonOk = (reason: string) => reason.trim().length >= REASON_MIN && reason.trim().length <= REASON_MAX;

/** The PUT body; `remove` sends two empty objects, which deletes the override row. */
export function overrideBody(staged: StagedOverrides | 'remove', expiresAt: string | null, reason: string) {
  if (staged === 'remove') return { features: {}, limits: {}, expiresAt: null, reason: reason.trim() };
  const set = overrideSet(staged);
  return set ? { ...set, expiresAt, reason: reason.trim() } : null;
}

/** An override whose end date has passed no longer applies (the server ignores it). */
export const overrideExpired = (expiresAt: string | null, now = Date.now()) => expiresAt !== null && new Date(expiresAt).getTime() <= now;

/** What Bodhinox's override changes against the plan: features turned on / off, limits raised / lowered (unlimited counts as raised). */
export interface OverrideSummary { unlocked: number; locked: number; raised: number; lowered: number }

/** Counts the stored override's differences from the plan; pass liveView(...) so an expired override counts as none. */
export function overrideSummary(view: PlatformEntitlements): OverrideSummary {
  const summary: OverrideSummary = { unlocked: 0, locked: 0, raised: 0, lowered: 0 };
  for (const f of view.features) {
    if (f.override === null || f.override === f.plan) continue;
    if (f.override) summary.unlocked += 1;
    else summary.locked += 1;
  }
  for (const l of view.limits) {
    if (l.override === undefined || l.override === l.plan) continue;
    if (l.override === null || (l.plan !== null && l.override > l.plan)) summary.raised += 1;
    else summary.lowered += 1;
  }
  return summary;
}

/**
 * The view the editor works from: with an expired override, as if no override were stored (the stored
 * values no longer apply, so the editor starts empty and a save sends only what the admin adds again).
 */
export function liveView(view: PlatformEntitlements, now = Date.now()): PlatformEntitlements {
  if (!view.override || !overrideExpired(view.override.expiresAt, now)) return view;
  return {
    ...view,
    features: view.features.map((f) => ({ ...f, override: null })),
    limits: view.limits.map((l) => {
      const copy = { ...l };
      delete copy.override;
      return copy;
    }),
  };
}

/** Limits in the catalogue's order (LIMITS); keys the catalogue does not know go last, as received. */
export function inCatalogueOrder<T extends { key: string }>(limits: readonly T[]): T[] {
  const rank = (key: string) => {
    const i = (LIMITS as readonly string[]).indexOf(key);
    return i === -1 ? LIMITS.length : i;
  };
  return limits.map((l, i) => [l, i] as const).sort(([a, i], [b, j]) => rank(a.key) - rank(b.key) || i - j).map(([l]) => l);
}

/** A payment amount typed in rupees (or the currency's main unit, up to 2 decimals) as minor units; null when not valid. */
export function toMinor(value: string): number | null {
  const trimmed = value.trim().replace(/,/g, '');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(trimmed)) return null;
  const minor = Math.round(Number(trimmed) * 100);
  return minor > 0 && Number.isSafeInteger(minor) ? minor : null;
}

/** Billing interval -> months, for the paid-until shortcut that matches the subscription's interval. */
export const intervalMonths = (interval: string | null | undefined): number =>
  (interval === 'year' ? 12 : interval === 'quarter' ? 3 : 1);

// ---------------------------------------------------------------- calling balance (ca3-a)

/** Part of a top-up with its GST, as the worker compares it with a refund at Razorpay. Exact for whole rupees. */
export const withGst = (paise: number, topup: { creditPaise: number; chargePaise: number }): number =>
  Number((BigInt(paise) * BigInt(topup.chargePaise)) / BigInt(topup.creditPaise));

/** The day in India at this moment, YYYY-MM-DD. */
export const indiaDay = (ms: number): string => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
/** Midnight in India at the start of a day, as an ISO time. */
export const indiaMidnight = (day: string): string => new Date(`${day}T00:00:00+05:30`).toISOString();

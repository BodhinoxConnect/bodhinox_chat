'use client';

import { authFetch } from '@/lib/auth/client';
import type { RegionFormat } from '@/lib/format/region';
import type { AppLocale } from './locales';

export interface LocaleState {
  language: AppLocale | null;
  workspace_language: AppLocale | null;
  effective: AppLocale;
  changed: boolean;
  /** The languages this deployment offers. */
  available: AppLocale[];
  region_format: RegionFormat | null;
  workspace_region_format: RegionFormat | null;
  effective_region: RegionFormat | null;
  /** This browser's region cookie was different, so formats on screen are from before. */
  region_changed: boolean;
  /** The region formats this deployment offers; [] while REGION_FORMAT_ENABLED is off. */
  regions: RegionFormat[];
}

/**
 * Ask the server for this member's interface language and region format; it
 * refreshes their cookies. Returns whether the page must reload its messages.
 */
export async function syncLocale(): Promise<LocaleState | null> {
  try {
    const response = await authFetch('/api/account/locale', { cache: 'no-store' });
    return response.ok ? ((await response.json()) as LocaleState) : null;
  } catch {
    return null;
  }
}

/** Store the member's own language (null follows the workspace default). */
export function saveLocale(language: AppLocale | null): Promise<LocaleState> {
  return put({ language });
}

/** Store the member's own region format (null follows the workspace's). */
export function saveRegion(region: RegionFormat | null): Promise<LocaleState> {
  return put({ region_format: region });
}

async function put(body: { language: AppLocale | null } | { region_format: RegionFormat | null }): Promise<LocaleState> {
  const response = await authFetch('/api/account/locale', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('locale');
  return (await response.json()) as LocaleState;
}

'use client';

import { authFetch } from '@/lib/auth/client';
import { activeRegion, type RegionFormat } from '@/lib/format/region';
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

const RELOADED_FOR = 'bodhinox:region-reload';

/**
 * Reload once when the page is drawn in another region format than the member's: an admin changed the workspace
 * region, another member signed in here, the workspace was switched, or the switch was turned off. The marker
 * stops a browser that cannot keep the cookie from reloading again and again. Returns whether it reloads.
 */
export function reloadForRegion(state: LocaleState): boolean {
  const wanted = state.effective_region ?? null;
  try {
    if (wanted === activeRegion()) {
      window.sessionStorage.removeItem(RELOADED_FOR);
      return false;
    }
    const marker = wanted ?? 'none';
    if (window.sessionStorage.getItem(RELOADED_FOR) === marker) return false;
    window.sessionStorage.setItem(RELOADED_FOR, marker);
  } catch {
    return false; // no session storage, so no way to stop a loop
  }
  window.location.reload();
  return true;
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

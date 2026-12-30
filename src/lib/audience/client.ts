'use client';
import { authFetch } from '@/lib/auth/client';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import { campaignReach } from '@/lib/broadcasts/campaign-client';
import type { AudienceFilter } from './filter';
import type { ChoiceForm } from './retarget-options';

export interface SegmentSummary { id: string; name: string; filter: AudienceFilter }

export async function fetchSegments(): Promise<SegmentSummary[]> {
  return (await fetchSegmentList()).segments;
}

/** The segments, and whether the builder may offer the best-customer groups (v1.4-i) and the audience tools (v3.1-b). */
export async function fetchSegmentList(): Promise<{ segments: SegmentSummary[]; rfmReady: boolean; audienceTools: boolean }> {
  const res = await authFetch('/api/segments', { cache: 'no-store' });
  if (!res.ok) throw new Error('Could not load segments');
  const body = (await res.json()) as { segments: SegmentSummary[]; rfm_ready?: boolean; audience_tools?: boolean };
  return { segments: body.segments, rfmReady: body.rfm_ready === true, audienceTools: body.audience_tools === true };
}

export async function previewSegment(source: { filter: AudienceFilter } | { segmentId: string }): Promise<{ total: number; sendable: number }> {
  const res = await authFetch('/api/segments/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(source),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || 'Could not count this audience');
  return payload as { total: number; sendable: number };
}

export interface ListSummary {
  id: string;
  name: string;
  member_count: number;
  /** v3.1-b: 'pending' while a frozen segment is being copied in, 'failed' when that could not finish. */
  freeze_state?: 'pending' | 'failed' | null;
}

export async function fetchLists(): Promise<ListSummary[]> {
  return (await fetchListsInfo()).lists;
}

/** The lists a picker may offer: not one still being copied from a frozen segment or whose copy failed, unless it is already chosen. */
export function pickableLists(lists: ListSummary[], chosen: readonly (string | undefined)[] = []): ListSummary[] {
  return lists.filter((list) => !list.freeze_state || chosen.includes(list.id));
}

/** The lists, and whether the audience tools (v3.1-b) may be offered. */
export async function fetchListsInfo(): Promise<{ lists: ListSummary[]; audienceTools: boolean }> {
  const res = await authFetch('/api/lists', { cache: 'no-store' });
  if (!res.ok) throw new Error('Could not load lists');
  const body = (await res.json()) as { lists: ListSummary[]; audience_tools?: boolean };
  return { lists: body.lists, audienceTools: body.audience_tools === true };
}

/** A new empty list; throws the server's error message. */
export async function createList(name: string): Promise<ListSummary> {
  const res = await authFetch('/api/lists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || '');
  return (payload as { list: ListSummary }).list;
}

/** Copies the people a segment matches now into a new list (v3.1-b); throws the server's error message. */
export async function freezeSegment(segmentId: string): Promise<{ list: ListSummary; queued: boolean }> {
  const res = await authFetch(`/api/segments/${segmentId}/freeze`, { method: 'POST' });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || '');
  return payload as { list: ListSummary; queued: boolean };
}

/** The choices for the v3.1-b conditions: the forms with choice questions, or one campaign's reply buttons. null when unavailable. */
export async function fetchRetargetOptions(): Promise<{ forms: ChoiceForm[] } | null>;
export async function fetchRetargetOptions(broadcastId: string): Promise<{ buttons: string[] } | null>;
export async function fetchRetargetOptions(broadcastId?: string): Promise<{ forms: ChoiceForm[] } | { buttons: string[] } | null> {
  const res = await authFetch(`/api/audience/retarget-options${broadcastId ? `?broadcastId=${broadcastId}` : ''}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Could not load the choices');
  return res.json();
}

/** Add or remove contacts; returns the server's error message on failure. */
export async function changeListMembers(listId: string, change: { add?: string[]; remove?: string[] }): Promise<void> {
  const res = await authFetch(`/api/lists/${listId}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not update the list');
}

/**
 * WhatsApp campaign reach, counted on the server by the rules creation applies (consent, a WhatsApp address,
 * excluded tags, skip-recent), so the number shown is the number sent. null while the audience is incomplete.
 * `whatsappConfigId`: the number the campaign goes out from; the workspace default when null.
 */
export async function audienceReach(audience: AudienceConfig, whatsappConfigId: string | null): Promise<number | null> {
  if ((audience.type === 'segment' && !audience.segmentId) || (audience.type === 'list' && !audience.listId)
    || (audience.type === 'tags' && !audience.tagIds?.length) || (audience.type === 'csv' && !audience.csvContacts?.length)
    || (audience.type === 'custom_field' && !(audience.customField?.fieldId && audience.customField.value))) return null;
  return (await campaignReach(audience, whatsappConfigId)).count;
}

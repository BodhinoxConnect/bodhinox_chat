// "Save as segment" on the People table: the filters in use as segment conditions.
import type { LeadTemperature } from '@/lib/ai/assess/temperature';
import type { AudienceCondition } from '@/lib/audience/filter';

export interface PeopleFilters {
  tagIds: string[];
  owner: string;
  consent: '' | 'opted_in' | 'opted_out';
  channel: '' | 'whatsapp' | 'instagram';
  subscribedOnly: boolean;
  lead: '' | LeadTemperature;
  search: string;
  /** A segment or list is open: it already decides who is shown. */
  viewLocked: boolean;
}

/**
 * The conditions a new segment starts with, or null when the filters cannot be saved:
 * nothing to save, a segment or list is open, or a filter that is not a segment condition
 * (owner, lead score, search) is in use.
 */
export function filtersAsSegmentConditions(f: PeopleFilters): AudienceCondition[] | null {
  const any = f.tagIds.length > 0 || f.consent !== '' || f.channel !== '' || f.subscribedOnly;
  if (!any || f.viewLocked || f.owner !== '' || f.lead !== '' || f.search.trim() !== '') return null;
  return [
    ...(f.tagIds.length > 0 ? [{ field: 'tags' as const, op: 'has_any' as const, tagIds: f.tagIds.slice(0, 50) }] : []),
    ...(f.consent ? [{ field: 'opted_out' as const, op: 'is' as const, value: f.consent === 'opted_out' }] : []),
    ...(f.channel === 'whatsapp' ? [{ field: 'whatsapp' as const, op: 'has_number' as const }] : []),
    ...(f.channel === 'instagram' ? [{ field: 'instagram' as const, op: 'has_identity' as const }] : []),
    ...(f.subscribedOnly ? [{ field: 'instagram_subscription' as const, op: 'subscribed' as const }] : []),
  ];
}

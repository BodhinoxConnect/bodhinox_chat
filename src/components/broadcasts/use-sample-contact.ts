'use client';

// The newest contact of the workspace and its custom field values, read once
// for the campaign wizard's preview (moved here from step 3 so the sticky
// phone preview and step 3 share one read). Workspace-scoped like every
// browser data read.

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/data/client';
import type { Contact } from '@/types';

export interface SampleContactState {
  contact: Contact | null;
  customValues: ReadonlyMap<string, string>;
  loading: boolean;
}

export function useSampleContact(): SampleContactState {
  const [state, setState] = useState<SampleContactState>({ contact: null, customValues: new Map(), loading: true });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const db = createClient();
      const { data } = await db.from('contacts').select('*').order('created_at', { ascending: false }).limit(1).maybeSingle();
      const contact = (data as Contact | null) ?? null;
      const customValues = new Map<string, string>();
      if (contact) {
        const { data: rows } = await db.from('contact_custom_values').select('custom_field_id, value').eq('contact_id', contact.id);
        for (const row of (rows ?? []) as { custom_field_id: string; value: string | null }[]) customValues.set(row.custom_field_id, row.value ?? '');
      }
      if (!cancelled) setState({ contact, customValues, loading: false });
    })().catch(() => { if (!cancelled) setState((s) => ({ ...s, loading: false })); });
    return () => { cancelled = true; };
  }, []);

  return state;
}

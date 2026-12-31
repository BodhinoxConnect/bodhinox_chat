'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/data/client';

/** The workspace's deal stages by name (with the pipeline's when there are several), read once when first needed; null while loading. */
export function useStages(needed: boolean): { id: string; name: string }[] | null {
  const [stages, setStages] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (!needed || stages) return;
    const db = createClient();
    Promise.all([
      db.from('pipelines').select('id,name').order('created_at'),
      db.from('pipeline_stages').select('id,name,pipeline_id').order('position'),
    ]).then(([p, s]) => {
      const pipelines = (p.data ?? []) as { id: string; name: string }[];
      const rows = (s.data ?? []) as { id: string; name: string; pipeline_id: string }[];
      setStages(pipelines.flatMap((pipeline) => rows.filter((row) => row.pipeline_id === pipeline.id)
        .map((row) => ({ id: row.id, name: pipelines.length > 1 ? `${pipeline.name} · ${row.name}` : row.name }))));
    }).catch(() => setStages([]));
  }, [needed, stages]);
  return stages;
}

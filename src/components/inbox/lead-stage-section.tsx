'use client';

// The chat side panel's Lead stage: where this contact's open deal sits in its
// pipeline, changed with one dropdown. It moves the deal exactly as the pipeline
// board does (a stage_id update through the tenant-scoped data client), so the
// board, the deal card and automations all see the same change.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Flag } from 'lucide-react';
import { toast } from 'sonner';
import { PANEL_SUBHEAD, PanelIcon } from '@/components/inbox/panel-icon';
import { createClient } from '@/lib/data/client';
import { useCan } from '@/hooks/use-can';

interface LeadDeal { id: string; title: string; stage_id: string; pipeline_id: string }
interface LeadStage { id: string; name: string; pipeline_id: string }

export function LeadStageSection({ contactId, embedded = false }: { contactId: string; /** Only the stage picker (nothing without an open deal), at the top of Deals. */ embedded?: boolean }) {
  const t = useTranslations('Inbox.sidebar');
  const canMove = useCan('send-messages');
  const [deals, setDeals] = useState<LeadDeal[]>([]);
  const [stages, setStages] = useState<LeadStage[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const db = createClient();
      const { data: dealRows } = await db
        .from('deals')
        .select('id,title,stage_id,pipeline_id')
        .eq('contact_id', contactId)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(3);
      const open = (dealRows ?? []) as LeadDeal[];
      let found: LeadStage[] = [];
      if (open.length > 0) {
        const { data: stageRows } = await db
          .from('pipeline_stages')
          .select('id,name,pipeline_id')
          .in('pipeline_id', [...new Set(open.map((d) => d.pipeline_id))])
          .order('position');
        found = (stageRows ?? []) as LeadStage[];
      }
      if (cancelled) return;
      setDeals(open);
      setStages(found);
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [contactId]);

  async function move(deal: LeadDeal, stageId: string) {
    if (stageId === deal.stage_id) return;
    const previous = deal.stage_id;
    setBusyId(deal.id);
    setDeals((all) => all.map((d) => (d.id === deal.id ? { ...d, stage_id: stageId } : d)));
    const { error } = await createClient().from('deals').update({ stage_id: stageId }).eq('id', deal.id);
    setBusyId(null);
    if (error) {
      setDeals((all) => all.map((d) => (d.id === deal.id ? { ...d, stage_id: previous } : d)));
      toast.error(t('leadStageFailed'));
      return;
    }
    toast.success(t('leadStageMoved', { stage: stages.find((s) => s.id === stageId)?.name ?? '' }));
  }

  const pickers = (
    <ul className="space-y-2">
      {deals.map((deal) => (
        <li key={deal.id}>
          {deals.length > 1 && <span className="text-muted-foreground mb-1 block truncate text-[11px]">{deal.title}</span>}
          <select
            aria-label={deals.length > 1 ? `${t('leadStage')}: ${deal.title}` : t('leadStage')}
            value={deal.stage_id}
            disabled={!canMove || busyId === deal.id}
            onChange={(event) => void move(deal, event.target.value)}
            className="border-border bg-muted text-foreground focus-visible:ring-ring/50 h-9 w-full cursor-pointer rounded-lg border px-2 text-[13px] font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          >
            {stages.filter((s) => s.pipeline_id === deal.pipeline_id).map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </li>
      ))}
    </ul>
  );

  if (embedded) {
    if (deals.length === 0) return null;
    return (
      <div data-panel-part="lead-stage" className="mt-1 mb-2">
        <h4 className={PANEL_SUBHEAD}>{t('leadStage')}</h4>
        {pickers}
      </div>
    );
  }

  return (
    <details>
      <summary className="studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold">
        <PanelIcon icon={Flag} tone="pink" />
        <h3>{t('leadStage')}</h3>
      </summary>
      {deals.length === 0 ? (
        <p className="text-muted-foreground mt-1 text-xs">{t('leadStageEmpty')}</p>
      ) : (
        <div className="mt-1">{pickers}</div>
      )}
    </details>
  );
}

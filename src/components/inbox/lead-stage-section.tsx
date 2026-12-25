'use client';

// The chat side panel's Lead stage: where this contact's open deal sits in its
// pipeline, changed with one dropdown. It moves the deal exactly as the pipeline
// board does (a stage_id update through the tenant-scoped data client), so the
// board, the deal card and automations all see the same change.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, Flag } from 'lucide-react';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from 'sonner';
import { PANEL_SUBHEAD, PanelIcon } from '@/components/inbox/panel-icon';
import { createClient } from '@/lib/data/client';
import { useCan } from '@/hooks/use-can';

export interface LeadDeal { id: string; title: string; stage_id: string; pipeline_id: string }
export interface LeadStage { id: string; name: string; pipeline_id: string }

/**
 * A deal's stage track: only its own pipeline's stages (in position order), the index of the
 * current one (0 when the stage is missing), and that stage. The menu offers only `path`, so a
 * move never names another pipeline's stage (the database refuses one too: deals_stage_pipeline_fkey).
 */
export function stageTrack(deal: Pick<LeadDeal, 'stage_id' | 'pipeline_id'>, stages: readonly LeadStage[]) {
  const path = stages.filter((s) => s.pipeline_id === deal.pipeline_id);
  const at = Math.max(0, path.findIndex((s) => s.id === deal.stage_id));
  return { path, at, current: path[at] as LeadStage | undefined };
}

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

  // Each open lead as a stage tracker: the stage name and "3 of 5" (the menu to move it), over a
  // bar of one segment per stage, filled up to the current one.
  const pickers = (
    <ul className="space-y-2">
      {deals.map((deal) => {
        const { path, at, current } = stageTrack(deal, stages);
        const label = deals.length > 1 ? `${t('leadStage')}: ${deal.title}` : t('leadStage');
        const busy = busyId === deal.id;
        const face = (
          <>
            <span className="flex w-full items-center gap-2">
              <span className="min-w-0 flex-1 text-start">
                {deals.length > 1 && <span className="text-muted-foreground block truncate text-[11px] font-normal">{deal.title}</span>}
                <span className="block truncate text-[13px] font-semibold">{current?.name ?? '—'}</span>
              </span>
              <span className="text-muted-foreground shrink-0 text-[11px] font-medium tabular-nums">
                {t('stageOf', { n: at + 1, total: path.length })}
              </span>
              {canMove && <ChevronDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden />}
            </span>
            <span aria-hidden className="mt-2 flex w-full gap-1">
              {path.map((s, i) => (
                <span
                  key={s.id}
                  className={cn('h-1 flex-1 rounded-full transition-colors duration-300', i <= at ? 'bg-violet-500' : 'bg-muted-foreground/15')}
                />
              ))}
            </span>
          </>
        );
        const card = 'bg-card ring-border/80 block w-full rounded-xl px-3 py-2.5 ring-1';
        return (
          <li key={deal.id} data-lead-stage={current?.id}>
            {canMove ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={`${label}: ${current?.name ?? ''}`}
                  disabled={busy}
                  className={cn(card, 'hover:ring-border cursor-pointer transition-shadow duration-150 outline-none hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-70')}
                >
                  {face}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-56">
                  <DropdownMenuRadioGroup value={deal.stage_id} onValueChange={(value) => void move(deal, String(value))}>
                    {path.map((s, i) => (
                      <DropdownMenuRadioItem key={s.id} value={s.id}>
                        <span
                          aria-hidden
                          className={cn(
                            'grid size-5 shrink-0 place-items-center rounded-full text-[10px] font-semibold tabular-nums',
                            i < at ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300' : i === at ? 'bg-violet-500 text-white' : 'bg-muted text-muted-foreground'
                          )}
                        >
                          {i + 1}
                        </span>
                        <span className="truncate">{s.name}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <div role="group" aria-label={`${label}: ${current?.name ?? ''}`} className={card}>{face}</div>
            )}
          </li>
        );
      })}
    </ul>
  );

  if (embedded) {
    if (deals.length === 0) return null;
    return (
      <div data-panel-part="lead-stage" className="mt-1 mb-2" data-support-area="inbox.contact-sidebar.lead-stage">
        <h4 className={PANEL_SUBHEAD}>{t('leadStage')}</h4>
        {pickers}
      </div>
    );
  }

  return (
    <details data-support-area="inbox.contact-sidebar.lead-stage">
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

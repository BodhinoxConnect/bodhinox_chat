'use client';

// The sales pipeline on both Leads lists (AD_LEAD_DEALS_ENABLED): a lead's stage as a chip, the filter by stage, and "Add to
// pipeline" (pipeline, stage and who it is assigned to) for a contact without an open deal. Shown only to members with access
// to the area Deals; adding needs agent or higher there. The server checks both again.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Handshake, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import type { LeadDealDto } from '@/lib/meta-ads/lead-deals';
import type { RowAction } from './ads-ui';

type Named = { id: string; name: string };
type Stage = Named & { pipeline_id: string };
type Member = { id: string; full_name: string | null; email: string | null };
export interface PipelineChoices { pipelines: Named[]; stages: Stage[] }
type Lead = { contactId: string | null; name: string; deal?: LeadDealDto | null };

const NOTHING: PipelineChoices = { pipelines: [], stages: [] };

/** A lead can be added when it has a contact, the server told us about its deal, and that deal is not open. */
export const addable = (lead: Lead): lead is Lead & { contactId: string } => !!lead.contactId && lead.deal !== undefined && lead.deal?.status !== 'open';

/** The stage in words: its name, and whether the deal is won or lost. */
function useStageText() {
  const t = useTranslations('Sales.deal');
  return (deal: LeadDealDto) => (deal.status === 'open' ? deal.stage : `${deal.stage} · ${t(deal.status === 'won' ? 'closedWon' : 'closedLost')}`);
}

export function StageChip({ deal }: { deal: LeadDealDto }) {
  const t = useTranslations('Pipelines.form');
  const text = useStageText();
  return (
    <span title={deal.pipeline} className="max-w-full rounded-full bg-muted px-2 py-0.5 text-xs font-medium wrap-anywhere text-muted-foreground" data-testid="lead-stage">
      <span className="sr-only">{t('stage')}: </span>{text(deal)}
    </span>
  );
}

/** What a list needs to show and make deals. `shown` is false while the switch is off or the member has no access to Deals. */
export function useLeadDeals(on: boolean, onDeal: (contactId: string, deal: LeadDealDto) => void) {
  const t = useTranslations('Ads.leads.pipeline');
  const tAny = useTranslations('Automations.eventTriggers');
  const tForm = useTranslations('Pipelines.form');
  const router = useRouter();
  const text = useStageText();
  const shown = !useAreaAccess().isClosed('deals') && on;
  const canAdd = useCan('send-messages', 'deals') && shown;
  const [choices, setChoices] = useState<PipelineChoices>(NOTHING);
  const [adding, setAdding] = useState<{ contactId: string; name: string } | null>(null);

  useEffect(() => {
    if (!shown) return;
    let live = true;
    const db = createClient();
    void Promise.all([
      db.from('pipelines').select('id,name').order('created_at').limit(100),
      db.from('pipeline_stages').select('id,name,pipeline_id').order('position').limit(1000),
    ]).then(([pipelines, stages]) => {
      if (live) setChoices({ pipelines: (pipelines.data ?? []) as Named[], stages: (stages.data ?? []) as Stage[] });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [shown]);

  return {
    shown,
    /** The stage of a lead for its details. */
    stageText: (deal: LeadDealDto | null) => (deal ? `${deal.pipeline}: ${text(deal)}` : t('none')),
    /** The name of the picked filter, for its chip. */
    filterText: (stage: string) => (stage === 'none' ? t('none') : choices.stages.find((s) => s.id === stage)?.name ?? tForm('stage')),
    filter: (value: string, onChange: (stage: string) => void) => (
      <OptionSelect aria-label={tForm('stage')} value={value} onValueChange={onChange}
        options={[
          { value: '', label: tAny('anyStage') },
          { value: 'none', label: t('none') },
          ...choices.stages.map((s) => ({
            value: s.id, label: s.name,
            ...(choices.pipelines.length > 1 && { group: choices.pipelines.find((p) => p.id === s.pipeline_id)?.name }),
          })),
        ]} />
    ),
    /** Open the lead's deal; make one when it has no open deal and the member may. */
    actions: (lead: Lead): RowAction[] => {
      const { deal } = lead;
      return [
        ...(shown && deal ? [{ label: t('open'), icon: <Handshake className="size-4" />, onSelect: () => router.push(`/pipelines?deal=${encodeURIComponent(deal.id)}`) }] : []),
        ...(canAdd && addable(lead) ? [{ label: t('add'), icon: <Plus className="size-4" />, onSelect: () => setAdding({ contactId: lead.contactId, name: lead.name }) }] : []),
      ];
    },
    dialog: adding && (
      <AddToPipelineDialog key={adding.contactId} lead={adding} choices={choices} onClose={() => setAdding(null)}
        onDeal={(deal) => onDeal(adding.contactId, deal)} />
    ),
  };
}

export function AddToPipelineDialog({ lead, choices, onClose, onDeal }: {
  lead: { contactId: string; name: string }; choices: PipelineChoices; onClose: () => void; onDeal: (deal: LeadDealDto) => void;
}) {
  const t = useTranslations('Ads.leads.pipeline');
  const tForm = useTranslations('Pipelines.form');
  const tDeal = useTranslations('Sales.deal');
  const tSales = useTranslations('Analytics.sales');
  const [picked, setPicked] = useState({ pipelineId: '', stageId: '', assignedTo: '' });
  const [members, setMembers] = useState<Member[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void createClient().from('profiles').select('id,full_name,email').order('full_name')
      .then(({ data }) => { if (live) setMembers((data ?? []) as Member[]); });
    return () => { live = false; };
  }, []);

  // The first pipeline and its first stage until something else is picked.
  const pipelineId = picked.pipelineId || choices.pipelines[0]?.id || '';
  const stages = choices.stages.filter((s) => s.pipeline_id === pipelineId);
  const stageId = stages.some((s) => s.id === picked.stageId) ? picked.stageId : stages[0]?.id ?? '';

  async function save() {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/leads/deal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: lead.contactId, pipelineId, stageId, assignedTo: picked.assignedTo || null }),
      });
      const body = (await res.json().catch(() => ({}))) as { created?: boolean; deal?: LeadDealDto | null };
      if (!res.ok || !body.deal) {
        toast.error(t('failed'));
        return;
      }
      if (body.created) toast.success(t('added'));
      else toast.info(t('already'));
      onDeal(body.deal);
      onClose();
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="sm:max-w-sm" data-testid="lead-deal-dialog" data-support-area="ads.leads">
        <DialogHeader>
          <DialogTitle>{t('add')}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{lead.name}</DialogDescription>
        </DialogHeader>
        {choices.pipelines.length === 0 ? <p className="text-sm text-muted-foreground">{tSales('noPipeline')}</p> : (
          <div className="space-y-3">
            {choices.pipelines.length > 1 && (
              <div className="space-y-1.5">
                <Label htmlFor="lead-deal-pipeline">{tDeal('pipeline')}</Label>
                <OptionSelect id="lead-deal-pipeline" value={pipelineId} disabled={busy}
                  onValueChange={(id) => setPicked((prev) => ({ ...prev, pipelineId: id, stageId: '' }))}
                  options={choices.pipelines.map((p) => ({ value: p.id, label: p.name }))} />
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="lead-deal-stage">{tForm('stage')}</Label>
              <OptionSelect id="lead-deal-stage" value={stageId} disabled={busy}
                onValueChange={(id) => setPicked((prev) => ({ ...prev, stageId: id }))}
                options={stages.map((s) => ({ value: s.id, label: s.name }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lead-deal-owner">{tForm('assignedTo')}</Label>
              <OptionSelect id="lead-deal-owner" value={picked.assignedTo} disabled={busy}
                onValueChange={(id) => setPicked((prev) => ({ ...prev, assignedTo: id }))}
                options={[{ value: '', label: tForm('unassigned') }, ...members.map((m) => ({ value: m.id, label: m.full_name || m.email || m.id }))]} />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{tForm('cancel')}</Button>
          <Button type="button" disabled={busy || !stageId} onClick={() => void save()}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

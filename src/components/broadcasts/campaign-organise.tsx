'use client';

// Campaign labels and the archive on the Broadcasts screens (v3.1-c). Nothing here shows, and nothing but the one
// probe is requested, while GET /api/broadcasts/organise answers 404 (CAMPAIGN_ORGANISE_ENABLED off).

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Check, Loader2, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { LabelDot } from '@/components/inbox/label-picker';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { authFetch } from '@/lib/auth/client';
import { setCampaignLabels } from '@/lib/broadcasts/campaign-client';
import type { CampaignLabels } from '@/lib/broadcasts/organise';
import { LABEL_LIMITS } from '@/lib/broadcasts/organise-flag';
import { cn } from '@/lib/utils';
import { labelColor } from './campaign-organise-ui';

const URL_BASE = '/api/broadcasts/organise';
let known: boolean | undefined;
let probe: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

/** Called when the answer becomes known, so every part of a page switches together, whichever of them asked. */
export function subscribeOrganise(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Whether the feature is on, asked once per page load. A network or server error reads as off and is asked again. */
export function organiseEnabled(): Promise<boolean> {
  if (known !== undefined) return Promise.resolve(known);
  probe ??= authFetch(URL_BASE, { cache: 'no-store' })
    .then((response) => {
      if (response.ok) known = true;
      else if (response.status === 404) known = false;
      if (known !== undefined) listeners.forEach((listener) => listener());
      return known === true;
    })
    .catch(() => false)
    .finally(() => { probe = null; });
  return probe;
}

/** The answer when it is already known. */
export function organiseKnown(): boolean | undefined {
  return known;
}

export function useOrganiseEnabled(): boolean {
  useEffect(() => { void organiseEnabled(); }, []);
  return useSyncExternalStore(subscribeOrganise, () => known === true, () => false);
}

async function readLabels(query: string): Promise<CampaignLabels & { ids?: string[] }> {
  const response = await authFetch(`${URL_BASE}?${query}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load the labels');
  return response.json();
}

/** The campaigns carrying a label (newest 1,000), for the list's `id in (…)` filter. */
export async function campaignIdsForLabel(name: string): Promise<string[]> {
  return (await readLabels(`label=${encodeURIComponent(name)}`)).ids ?? [];
}

const NONE: CampaignLabels = { labels: [], by_campaign: {} };

/** The workspace's labels and those of the listed campaigns; read again when the set or `version` changes. */
export function useCampaignLabels(ids: readonly string[], version: number): CampaignLabels {
  const on = useOrganiseEnabled();
  const key = [...ids].sort().join(',');
  const [data, setData] = useState<CampaignLabels>(NONE);
  useEffect(() => {
    if (!on) return;
    let live = true;
    readLabels(`ids=${encodeURIComponent(key)}`).then((body) => { if (live) setData(body); }).catch(() => {});
    return () => { live = false; };
  }, [on, key, version]);
  return data;
}

const SHOWN = 3;

export function CampaignLabelChips({ labels, className }: { labels: readonly string[] | undefined; className?: string }) {
  const t = useTranslations('Campaigns.organise');
  if (!labels?.length) return null;
  const rest = labels.slice(SHOWN);
  return (
    <ul aria-label={t('labelsTitle')} className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {labels.slice(0, SHOWN).map((name) => (
        <li key={name} className="inline-flex h-5 items-center gap-1.5 rounded-full border border-border px-2 text-[11px] text-muted-foreground">
          <LabelDot color={labelColor(name)} />
          <span className="max-w-32 truncate">{name}</span>
        </li>
      ))}
      {rest.length > 0 && (
        <li className="text-[11px] text-muted-foreground" title={rest.join(', ')}>{t('moreLabels', { count: rest.length })}</li>
      )}
    </ul>
  );
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Choose a campaign's labels: every label of the workspace as a toggle, and a field for a new one. */
export function CampaignLabelsDialog({ campaign, onClose, onSaved }: {
  campaign: { id: string; name: string } | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const t = useTranslations('Campaigns.organise');
  return (
    <Dialog open={campaign !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent data-support-area="campaigns.broadcasts.labels" className="bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('labelsTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('labelsHint', { name: campaign?.name ?? '' })}</DialogDescription>
        </DialogHeader>
        {campaign && <LabelsForm key={campaign.id} id={campaign.id} onClose={onClose} onSaved={onSaved} />}
      </DialogContent>
    </Dialog>
  );
}

function LabelsForm({ id, onClose, onSaved }: { id: string; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const t = useTranslations('Campaigns.organise');
  const tActions = useTranslations('Campaigns.actions');
  const [all, setAll] = useState<string[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    readLabels(`ids=${encodeURIComponent(id)}`)
      .then((body) => {
        if (!live) return;
        setAll(body.labels.map((label) => label.name));
        setChosen(body.by_campaign[id] ?? []);
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [id, attempt]);

  if (failed) return <InlineError onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />;
  if (!all) return <div className="flex justify-center py-8"><Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden /></div>;

  const full = chosen.length >= LABEL_LIMITS.perCampaign;
  const isOn = (label: string) => chosen.some((x) => same(x, label));
  const toggle = (label: string) => setChosen((now) => (now.some((x) => same(x, label)) ? now.filter((x) => !same(x, label)) : [...now, label]));

  function add(event: React.FormEvent) {
    event.preventDefault();
    const typed = name.normalize('NFC').replace(/\s+/g, ' ').trim();
    if (!typed) return;
    const existing = all!.find((label) => same(label, typed));
    if (!existing) setAll([...all!, typed]);
    if (!isOn(typed)) toggle(existing ?? typed);
    setName('');
  }

  async function save() {
    setBusy(true);
    try {
      await setCampaignLabels(id, chosen);
      toast.success(t('saved'));
      onClose();
      await onSaved();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      toast.error(code === 'label_limit' ? t('workspaceLimit', { max: LABEL_LIMITS.perWorkspace }) : t('saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="space-y-3">
        {all.length > 0 && (
          <ul className="flex max-h-60 flex-wrap gap-1.5 overflow-y-auto p-0.5">
            {all.map((label) => {
              const on = isOn(label);
              return (
                <li key={label}>
                  <button
                    type="button"
                    aria-pressed={on}
                    disabled={busy || (!on && full)}
                    onClick={() => toggle(label)}
                    className={cn(
                      'focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs outline-none focus-visible:ring-2 disabled:opacity-50',
                      on ? 'border-primary/40 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted',
                    )}
                  >
                    <LabelDot color={labelColor(label)} />
                    <span className="max-w-48 truncate">{label}</span>
                    {on && <Check className="size-3" aria-hidden />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <form onSubmit={add} className="flex items-center gap-2">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={LABEL_LIMITS.nameChars}
            placeholder={t('newLabelPlaceholder')}
            aria-label={t('newLabelPlaceholder')}
            disabled={busy || full}
          />
          <Button type="submit" variant="outline" disabled={busy || full || !name.trim()}>
            <Plus />
            {t('addLabel')}
          </Button>
        </form>
        <p className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {t('perCampaignLimit', { count: chosen.length, max: LABEL_LIMITS.perCampaign })}
        </p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>{tActions('cancel')}</Button>
        <Button onClick={() => void save()} disabled={busy}>
          {busy && <Loader2 className="animate-spin" />}
          {t('save')}
        </Button>
      </DialogFooter>
    </>
  );
}

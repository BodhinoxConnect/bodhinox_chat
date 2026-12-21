'use client';

// "Generate with AI": describe a goal, get a new DRAFT flow (never active).
// The server builds, validates and saves it; we just open it in the builder.

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { isChannel } from '@/lib/channels/capabilities';
import type { Channel } from '@/types';

/** Must match FLOW_GOAL_MAX in src/lib/ai/flow-generator.ts (checked by a test). */
export const GOAL_MAX = 5000;

export interface AiGenerateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with the new draft flow's id and the channel it was drafted for. */
  onCreated: (flowId: string, channel: Channel) => void;
  /** The channel to draft for; absent is WhatsApp. */
  channel?: Channel;
}

/** The goal, the busy flag and the request, shared by the dialog and the New automation dialog's AI view. */
export function useAiGenerate(onCreated: (flowId: string, channel: Channel) => void, onDone?: () => void, channel: Channel = 'whatsapp') {
  const t = useTranslations('AiFlowGenerator');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);

  async function generate() {
    const text = goal.trim();
    if (!text) return;
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/generate-flow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: text, channel }),
      });
      const payload = (await res.json().catch(() => ({}))) as { flow?: { id: string }; issues?: string[]; error?: string };
      if (!res.ok || !payload.flow) {
        toast.error(payload.error || t('failed'));
        return;
      }
      if (payload.issues?.length) toast.warning(t('createdWithIssues', { count: payload.issues.length }));
      else toast.success(t('created'));
      setGoal('');
      onDone?.();
      onCreated(payload.flow.id, channel);
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  }
  return { goal, setGoal, busy, generate };
}

/**
 * The channels this workspace may draft flows for. Starts as WhatsApp only and
 * asks the server once when `ask` is true (the workspace has Instagram on);
 * any failure keeps WhatsApp only.
 */
export function useAiGenerateChannels(ask: boolean): Channel[] {
  const [channels, setChannels] = useState<Channel[]>(['whatsapp']);
  useEffect(() => {
    if (!ask) return;
    let cancelled = false;
    authFetch('/api/ai/generate-flow', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as { channels?: unknown } | null;
        if (cancelled || !Array.isArray(json?.channels)) return;
        const list = json.channels.filter(isChannel);
        if (list.length > 0) setChannels(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ask]);
  return channels;
}

/** The goal box: what the flow should do. */
export function AiGoalField({ goal, setGoal, busy, autoFocus }: { goal: string; setGoal: (goal: string) => void; busy: boolean; autoFocus?: boolean }) {
  const t = useTranslations('AiFlowGenerator');
  return (
    <div className="space-y-1.5">
      <Label htmlFor="ai-flow-goal" className="text-muted-foreground">{t('goalLabel')}</Label>
      <Textarea
        id="ai-flow-goal"
        value={goal}
        maxLength={GOAL_MAX}
        rows={5}
        autoFocus={autoFocus}
        placeholder={t('goalPlaceholder')}
        onChange={(e) => setGoal(e.target.value)}
        disabled={busy}
        className="bg-muted"
      />
      <p className="text-xs text-muted-foreground">{t('draftNote')}</p>
    </div>
  );
}

/** Generate: spinner while the draft is built. */
export function AiGenerateButton({ busy, disabled, onClick, className }: { busy: boolean; disabled?: boolean; onClick: () => void; className?: string }) {
  const t = useTranslations('AiFlowGenerator');
  return (
    <Button data-ai={busy ? 'busy' : ''} onClick={onClick} disabled={busy || disabled} className={className}>
      {busy ? <Loader2 className="size-4 animate-spin" /> : <AiSparkles className="size-4" />}
      {busy ? t('generating') : t('generate')}
    </Button>
  );
}

export function AiGenerateDialog({ open, onOpenChange, onCreated, channel }: AiGenerateDialogProps) {
  const t = useTranslations('AiFlowGenerator');
  const { goal, setGoal, busy, generate } = useAiGenerate(onCreated, () => onOpenChange(false), channel);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('description')}</DialogDescription>
        </DialogHeader>
        <AiGoalField goal={goal} setGoal={setGoal} busy={busy} />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>{t('cancel')}</Button>
          <AiGenerateButton busy={busy} disabled={!goal.trim()} onClick={() => void generate()} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A "Generate with AI" button that owns its dialog — the one-line mount for the flows page. */
export function AiGenerateFlowButton({ onCreated, disabled }: { onCreated: (flowId: string, channel: Channel) => void; disabled?: boolean }) {
  const t = useTranslations('AiFlowGenerator');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" data-ai="" onClick={() => setOpen(true)} disabled={disabled}>
        <AiSparkles className="size-4" />
        {t('button')}
      </Button>
      <AiGenerateDialog open={open} onOpenChange={setOpen} onCreated={onCreated} />
    </>
  );
}

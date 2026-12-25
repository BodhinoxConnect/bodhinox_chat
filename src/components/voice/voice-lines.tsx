'use client';

// ca1-e the phone numbers the AI answers, in Settings › AI phone calls. An admin changes a line's label and agent; connecting a
// number is not done here.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { SettingsBlock, SettingsGroup } from '@/components/settings/settings-row';
import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import type { VoiceLinesPage, VoiceLineView } from '@/lib/voice/settings';

const URL = '/api/voice/lines';
const NO_AGENT = 'none';

/** The changed fields of a line, or null when there is nothing to save. */
export function lineChange(line: VoiceLineView, label: string, agentId: string | null): { label?: string; agent_id?: string | null } | null {
  const change = {
    ...(label.trim() && label.trim() !== line.label ? { label: label.trim() } : {}),
    ...(agentId !== (line.agent?.id ?? null) ? { agent_id: agentId } : {}),
  };
  return Object.keys(change).length ? change : null;
}

export function VoiceLines() {
  const [page, setPage] = useState<VoiceLinesPage | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void authFetch(URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() as Promise<VoiceLinesPage> : null)).catch(() => null)
      .then((body) => { if (live) setPage(body ?? 'failed'); });
    return () => { live = false; };
  }, [attempt]);
  return <VoiceLinesView page={page} onRetry={() => { setPage(null); setAttempt((n) => n + 1); }} />;
}

export function VoiceLinesView({ page, onRetry }: { page: VoiceLinesPage | 'failed' | null; onRetry: () => void }) {
  const t = useTranslations('Voice.lines');
  return (
    <SettingsGroup testId="voice-lines" title={t('title')} footer={t('help')}>
      {page === null ? <SettingsBlock><p role="status" className="text-muted-foreground text-sm">{t('loading')}</p></SettingsBlock>
        : page === 'failed' ? (
          <SettingsBlock className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm">{t('loadFailed')}</p>
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onRetry}>{t('retry')}</Button>
          </SettingsBlock>
        ) : page.lines.length === 0 ? <SettingsBlock><p className="text-muted-foreground text-sm">{t('none')}</p></SettingsBlock>
          : page.lines.map((line) => <VoiceLineRow key={line.id} initial={line} agents={page.agents} />)}
    </SettingsGroup>
  );
}

function VoiceLineRow({ initial, agents }: { initial: VoiceLineView; agents: VoiceLinesPage['agents'] }) {
  const t = useTranslations('Voice.lines');
  const [line, setLine] = useState(initial);
  const [label, setLabel] = useState(line.label);
  const [agentId, setAgentId] = useState(line.agent?.id ?? null);
  const [busy, setBusy] = useState(false);
  const change = lineChange(line, label, agentId);
  const id = `voice-line-${line.id}`;

  async function save() {
    if (!change) return;
    setBusy(true);
    const response = await authFetch(`${URL}/${line.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }).catch(() => null);
    const body = response?.ok ? await response.json().catch(() => null) as { line?: VoiceLineView } | null : null;
    setBusy(false);
    if (!body?.line) { toast.error(t('saveFailed')); return; }
    setLine(body.line);
    setLabel(body.line.label);
    setAgentId(body.line.agent?.id ?? null);
    toast.success(t('saved'));
  }

  return (
    <SettingsBlock className="space-y-3">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }} data-voice-line={line.id}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Ltr className="font-medium tabular-nums">{`+${line.phone_number}`}</Ltr>
          <Badge variant="secondary">{t(`statuses.${line.status}`)}</Badge>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-label`}>{t('label')}</Label>
            <Input id={`${id}-label`} className="min-h-11 sm:min-h-9" value={label} maxLength={80} disabled={busy} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-agent`}>{t('agent')}</Label>
            <Select value={agentId ?? NO_AGENT} onValueChange={(value) => { if (value) setAgentId(value === NO_AGENT ? null : value); }}>
              <SelectTrigger id={`${id}-agent`} className="min-h-11 w-full sm:min-h-9" disabled={busy}>
                <SelectValue>{(value: string) => <Bdi>{agents.find((agent) => agent.id === value)?.name ?? t('noAgent')}</Bdi>}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_AGENT}>{t('noAgent')}</SelectItem>
                {agents.map((agent) => <SelectItem key={agent.id} value={agent.id}><Bdi>{agent.name}</Bdi></SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        {!line.agent_answers && (
          <p className="flex items-start gap-2 text-sm" data-voice-line-refused>
            <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{t('refused')} {line.agent ? t('refusedAgentOff') : t('refusedNoAgent')}</span>
          </p>
        )}
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !change || !label.trim()}>{t('save')}</Button>
      </form>
    </SettingsBlock>
  );
}

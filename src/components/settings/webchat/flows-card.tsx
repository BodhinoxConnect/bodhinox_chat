'use client';

/**
 * Settings > Channels > Website chat > Flows (left-e; shown only while WEBCHAT_FLOWS_ENABLED is on): the
 * website chat's flows, and a new one. Set live, pause, archive and delete are in the flow editor.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Plus, Workflow } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { triggerTitleKey } from '@/components/flows/triggers/trigger-form';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import { flowEditorPath } from '@/lib/channels/routes';
import type { FlowTriggerType } from '@/lib/flows/types';
import { SettingsBlock, SettingsGroup } from '../settings-row';

interface WebchatFlow { id: string; name: string; status: 'draft' | 'active' | 'paused' | 'archived'; trigger_type: FlowTriggerType;
  trigger_config: Record<string, unknown> | null }

const STATUS = { draft: 'draft', active: 'live', paused: 'stopped', archived: 'archived' } as const;

/** `canCreate`: the plan has website chat. */
export function WebchatFlowsCard({ canCreate }: { canCreate: boolean }) {
  const t = useTranslations('Flows.webchat');
  const tStatus = useTranslations('Flows.listRow.status');
  const tBuilder = useTranslations('Flows.builder');
  const router = useRouter();
  const [flows, setFlows] = useState<WebchatFlow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/flows?channel=webchat', { cache: 'no-store' });
      if (!res.ok) throw new Error('load');
      setFlows(((await res.json()) as { flows: WebchatFlow[] }).flows.filter((flow) => flow.status !== 'archived'));
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const res = await authFetch('/api/flows', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), channel_scope: 'webchat', trigger_type: 'first_inbound_message', trigger_config: {} }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string }; error?: string };
      if (!res.ok || !json.flow) { toast.error(json.error ?? t('createFailed')); return; }
      router.push(flowEditorPath('webchat', json.flow.id));
    } catch {
      toast.error(t('createFailed'));
    } finally {
      setBusy(false);
    }
  };
  const trigger = (flow: WebchatFlow) => flow.trigger_type === 'first_inbound_message' && flow.trigger_config?.webchat_when === 'prechat_submitted'
    ? t('prechatTrigger') : tBuilder(triggerTitleKey(flow.trigger_type, 'webchat'));

  return (
    <SettingsGroup title={t('title')} footer={t('footer')}
      action={flows && !creating ? (
        <Button type="button" size="sm" variant="ghost" disabled={!canCreate} onClick={() => setCreating(true)} data-testid="webchat-new-flow">
          <Plus className="size-4" aria-hidden />{t('newFlow')}
        </Button>
      ) : undefined}>
      {!flows && !failed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
      {!flows && failed && <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>}
      {creating && (
        <SettingsBlock className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="webchat-new-flow-name" className="text-sm font-medium text-foreground">{t('name')}</label>
            <Input id="webchat-new-flow-name" value={name} maxLength={120} placeholder={t('namePlaceholder')}
              onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setCreating(false)}>{t('cancel')}</Button>
            <Button type="button" onClick={() => void create()} disabled={busy || !name.trim()}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('create')}
            </Button>
          </div>
        </SettingsBlock>
      )}
      {flows && flows.length === 0 && !creating && (
        <SettingsBlock><p className="text-sm text-muted-foreground" data-testid="webchat-flows-empty">{t('empty')}</p></SettingsBlock>
      )}
      {flows?.map((flow) => (
        <GroupedListRow key={flow.id} onClick={() => router.push(flowEditorPath('webchat', flow.id))}
          leading={<Workflow className="size-4 text-muted-foreground" aria-hidden />}
          title={<span className="flex items-center gap-2" data-testid="webchat-flow-row">
            <span className="truncate">{flow.name}</span>
            <Badge variant={flow.status === 'active' ? 'secondary' : 'outline'}>{tStatus(STATUS[flow.status])}</Badge>
          </span>}
          subtitle={trigger(flow)} chevron />
      ))}
    </SettingsGroup>
  );
}

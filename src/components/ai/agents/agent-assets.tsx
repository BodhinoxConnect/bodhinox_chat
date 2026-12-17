'use client';

// "Messages the AI may send": the agent's allowed saved messages and approved templates (agent editor, v1.5-d). Every
// change saves the whole list at once through PUT /api/ai/agents/:id/assets; a failed save puts the last saved list back.

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import type { AgentAssetList, AgentAssetView } from '@/lib/ai/agent-assets';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';

/** ASSET_WHEN_MAX of '@/lib/ai/agent-assets' (server only, so not imported). */
const WHEN_MAX = 200;

type Entry = Pick<AgentAssetView, 'kind' | 'ref_id' | 'when_to_use'>;
const keyOf = (a: Pick<Entry, 'kind' | 'ref_id'>) => `${a.kind}:${a.ref_id}`;

export function AgentAssets({ agentId }: { agentId: string }) {
  const t = useTranslations('AiStudio.assets');
  const [view, setView] = useState<AgentAssetList | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // Counts the refused saves, so the fields show the last saved words again.
  const [refused, setRefused] = useState(0);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch(`/api/ai/agents/${agentId}/assets`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.assets)) throw new Error();
      setView(data);
    } catch {
      setFailed(true);
    }
  }, [agentId]);
  useEffect(() => { void load(); }, [load]);

  const save = async (entries: readonly Entry[]) => {
    setSaving(true);
    try {
      const res = await authFetch(`/api/ai/agents/${agentId}/assets`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assets: entries.map(({ kind, ref_id, when_to_use }) => ({ kind, ref_id, when_to_use })) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.assets)) {
        setRefused((n) => n + 1);
        toast.error(data.error ?? t('saveFailed'));
        return;
      }
      setView(data);
    } catch {
      setRefused((n) => n + 1);
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => void load()} />;
  if (!view) return <PageLoading rows={2} />;
  return <AgentAssetsList key={refused} view={view} saving={saving} onSave={save} />;
}

/** The list itself (pure render, unit-tested). `onSave` gets the whole new list. */
export function AgentAssetsList({ view, saving = false, onSave }: {
  view: AgentAssetList;
  saving?: boolean;
  onSave: (entries: readonly Entry[]) => void | Promise<void>;
}) {
  const t = useTranslations('AiStudio.assets');
  const listed = new Set(view.assets.map(keyOf));
  const free = (view.available ?? []).filter((a) => !listed.has(keyOf(a)));
  const kindLabel = (kind: Entry['kind']) => t(kind === 'template' ? 'template' : 'savedMessage');
  return (
    <div className="space-y-3">
      <GroupedList header={t('title')} footer={t('costNote')}>
        {view.assets.length ? view.assets.map((asset, index) => (
          <GroupedListRow key={asset.id}
            title={asset.name}
            subtitle={(
              <>
                <span className="block truncate">{kindLabel(asset.kind)}{asset.category ? ` · ${asset.category}` : ''}</span>
                {asset.preview && <span className="block truncate">{asset.preview}</span>}
                {asset.problem && <span className="block whitespace-normal text-destructive">{t(`problems.${asset.problem}`)}</span>}
                <Input className="mt-1.5 text-foreground" defaultValue={asset.when_to_use} maxLength={WHEN_MAX} disabled={saving}
                  aria-label={t('whenLabel', { name: asset.name })} placeholder={t('whenPlaceholder')}
                  onBlur={(e) => {
                    const when = e.target.value.replace(/\s+/g, ' ').trim();
                    if (when !== asset.when_to_use) void onSave(view.assets.map((a, i) => (i === index ? { ...a, when_to_use: when } : a)));
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
              </>
            )}
            trailing={(
              <Button type="button" variant="ghost" size="icon" disabled={saving} aria-label={t('remove', { name: asset.name })}
                onClick={() => void onSave(view.assets.filter((_, i) => i !== index))}>
                <X aria-hidden />
              </Button>
            )} />
        )) : <GroupedListRow title={t('empty')} />}
      </GroupedList>
      {view.assets.length >= view.max ? <p className="px-4 text-footnote text-muted-foreground">{t('full', { max: view.max })}</p>
        : free.length > 0 && (
          <OptionSelect value="" placeholder={t('add')} aria-label={t('add')} disabled={saving}
            options={free.map((a) => ({ value: keyOf(a), label: a.name, group: kindLabel(a.kind) }))}
            onValueChange={(next) => {
              const added = free.find((a) => keyOf(a) === next);
              if (added) void onSave([...view.assets, { kind: added.kind, ref_id: added.ref_id, when_to_use: '' }]);
            }} />
        )}
    </div>
  );
}

'use client';

// "Messages the AI may send": the agent's allowed saved messages and approved templates (agent editor, v1.5-d), and its
// pictures and documents from the media library while the AI may send them (v1.5-e). Every
// change saves the whole list through PUT /api/ai/agents/:id/assets, one save after another (./list-saver), so nothing is
// disabled meanwhile and a click that also ends an edit is not lost; a failed save puts the last saved list back.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { FileText, ImageIcon, X } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import type { AgentAssetList, AgentAssetView } from '@/lib/ai/agent-assets';
import { MediaPicker } from '@/components/inbox/media-library/media-picker';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { listSaver } from './list-saver';

/** ASSET_WHEN_MAX of '@/lib/ai/agent-assets' (server only, so not imported). */
const WHEN_MAX = 200;
/** The picture types WhatsApp shows as a photo (PHOTO_TYPES of '@/lib/ai/customer-context'). */
const PICTURES = ['image/jpeg', 'image/png'];
const KIND_LABEL = { saved_message: 'savedMessage', template: 'template', media: 'picture', document: 'document' } as const;

type Entry = Pick<AgentAssetView, 'kind' | 'ref_id' | 'when_to_use'>;
type Change = (list: readonly Entry[]) => readonly Entry[];
const keyOf = (a: Pick<Entry, 'kind' | 'ref_id'>) => `${a.kind}:${a.ref_id}`;
const toEntries = (assets: readonly Entry[]): Entry[] => assets.map(({ kind, ref_id, when_to_use }) => ({ kind, ref_id, when_to_use }));

/** The server's own message for a refused save; empty when it gave none. */
class SaveError extends Error { constructor(message: unknown) { super(typeof message === 'string' ? message : ''); } }

export function AgentAssets({ agentId }: { agentId: string }) {
  const t = useTranslations('AiStudio.assets');
  const [view, setView] = useState<AgentAssetList | null>(null);
  const [failed, setFailed] = useState(false);
  // Counts the refused saves, so the fields show the last saved words again.
  const [refused, setRefused] = useState(0);
  const saver = useRef<((change: Change) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch(`/api/ai/agents/${agentId}/assets`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.assets)) throw new Error();
      const put = async (assets: readonly Entry[]): Promise<AgentAssetList> => {
        const saved = await authFetch(`/api/ai/agents/${agentId}/assets`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assets }),
        });
        const body = await saved.json().catch(() => ({}));
        if (!saved.ok || !Array.isArray(body.assets)) throw new SaveError(body.error);
        return body;
      };
      saver.current = listSaver(toEntries(data.assets), async (list) => {
        const next = await put(list);
        setView(next);
        return toEntries(next.assets);
      }, (error) => {
        setRefused((n) => n + 1);
        toast.error((error instanceof SaveError && error.message) || t('saveFailed'));
      });
      setView(data);
    } catch {
      setFailed(true);
    }
  }, [agentId, t]);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => void load()} />;
  if (!view) return <PageLoading rows={2} />;
  return <AgentAssetsList key={refused} view={view} onChange={(change) => void saver.current?.(change)} />;
}

/** The list itself (pure render, unit-tested). `onChange` gets a change to apply to the latest list, which may be newer than `view`. */
export function AgentAssetsList({ view, onChange }: {
  view: AgentAssetList;
  onChange: (change: Change) => void;
}) {
  const t = useTranslations('AiStudio.assets');
  const [picking, setPicking] = useState(false);
  const full = view.assets.length >= view.max;
  const addEntry = (kind: Entry['kind'], ref_id: string) => onChange((list) => (list.length >= view.max || list.some((a) => keyOf(a) === keyOf({ kind, ref_id }))
    ? list : [...list, { kind, ref_id, when_to_use: '' }]));
  const listed = new Set(view.assets.map(keyOf));
  const free = (view.available ?? []).filter((a) => !listed.has(keyOf(a)));
  const kindLabel = (kind: Entry['kind']) => t(KIND_LABEL[kind]);
  return (
    <div className="space-y-3">
      <GroupedList header={t('title')} footer={t('costNote')}>
        {view.assets.length ? view.assets.map((asset) => (
          <GroupedListRow key={keyOf(asset)}
            leading={asset.kind === 'media' ? <ImageIcon aria-hidden /> : asset.kind === 'document' ? <FileText aria-hidden /> : undefined}
            title={asset.name}
            subtitle={(
              <>
                <span className="block truncate">{kindLabel(asset.kind)}{asset.category ? ` · ${asset.category}` : ''}</span>
                {asset.preview && <span className="block truncate">{asset.preview}</span>}
                {asset.problem && <span className="block whitespace-normal text-destructive">{t(`problems.${asset.problem}`)}</span>}
                <Input className="mt-1.5 text-foreground" defaultValue={asset.when_to_use} maxLength={WHEN_MAX}
                  aria-label={t('whenLabel', { name: asset.name })} placeholder={t('whenPlaceholder')}
                  onBlur={(e) => {
                    const when = e.target.value.replace(/\s+/g, ' ').trim();
                    onChange((list) => list.map((a) => (keyOf(a) === keyOf(asset) ? { ...a, when_to_use: when } : a)));
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
              </>
            )}
            trailing={(
              <Button type="button" variant="ghost" size="icon" aria-label={t('remove', { name: asset.name })}
                onClick={() => onChange((list) => list.filter((a) => keyOf(a) !== keyOf(asset)))}>
                <X aria-hidden />
              </Button>
            )} />
        )) : <GroupedListRow title={t('empty')} />}
      </GroupedList>
      {full ? <p className="px-4 text-footnote text-muted-foreground">{t('full', { max: view.max })}</p>
        : free.length > 0 && (
          <OptionSelect value="" placeholder={t('add')} aria-label={t('add')}
            options={free.map((a) => ({ value: keyOf(a), label: a.name, group: kindLabel(a.kind) }))}
            onValueChange={(next) => {
              const added = free.find((a) => keyOf(a) === next);
              if (added) addEntry(added.kind, added.ref_id);
            }} />
        )}
      {view.files_available && (
        <>
          {!full && (
            <>
              <Button type="button" variant="outline" onClick={() => setPicking(true)}>{t('addFile')}</Button>
              <MediaPicker open={picking} onOpenChange={setPicking} initialKind="document" onPick={(file) => {
                const picture = PICTURES.includes(file.content_type.split(';')[0].trim().toLowerCase());
                if (!picture && file.kind !== 'document') { toast.error(t('unsupportedFile')); return; }
                addEntry(picture ? 'media' : 'document', file.id);
              }} />
            </>
          )}
          <p className="px-4 text-footnote text-muted-foreground">{t('fileHint')} {t('photosHint')}</p>
        </>
      )}
    </div>
  );
}

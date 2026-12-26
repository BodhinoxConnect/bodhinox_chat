'use client';

// Stage 5 (5E): the open conversation's labels, in the inbox contact panel.
// Only the applied labels show; "Add label" opens the picker of every label.
// Labels are applied by hand (no auto-apply rules); agents and above apply and
// create them, viewers see them. The personal favourite sits in the thread's ⋯ menu.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Bookmark, Check, Hash, Plus, Trash2 } from 'lucide-react';
import { PanelIcon } from '@/components/inbox/panel-icon';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useConfirm } from '@/components/ui/confirm-dialog';
import type { InboxFolders } from '@/components/inbox/use-inbox-folders';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { LABEL_COLORS, STAGE5_LIMITS, type LabelColor } from '@/types';

/** Theme-following dot colour per label palette token. */
export const LABEL_DOT_CLASS: Record<LabelColor, string> = {
  gray: 'bg-muted-foreground',
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  amber: 'bg-amber-500',
  green: 'bg-emerald-500',
  teal: 'bg-teal-500',
  blue: 'bg-blue-500',
  violet: 'bg-violet-500',
  pink: 'bg-pink-500',
};

export function LabelDot({ color, className }: { color: LabelColor; className?: string }) {
  return <span aria-hidden className={cn('inline-block h-2 w-2 shrink-0 rounded-full', LABEL_DOT_CLASS[color], className)} />;
}

/** A04 (198): the small mark of a label that is a topic. */
function TopicMark({ label }: { label: string }) {
  return (
    <span title={label} className="inline-flex shrink-0">
      <Hash className="size-3 opacity-70" aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}

interface LabelPickerProps {
  conversationId: string;
  folders: InboxFolders;
  /** A04 (198): a label can be a topic here. */
  topicsOn?: boolean;
  /** Agents and above apply and create labels. */
  canEdit: boolean;
  /** Only owners and admins delete a label (decision D3). */
  canDelete: boolean;
}

export function LabelPicker({ conversationId, folders, topicsOn = false, canEdit, canDelete }: LabelPickerProps) {
  const t = useTranslations('Inbox.labels');
  const tSidebar = useTranslations('Inbox.sidebar');
  const confirm = useConfirm();
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState<LabelColor>('blue');
  const [topic, setTopic] = useState(false);
  const [busy, setBusy] = useState(false);
  // Admins set what is a topic.
  const topics = canDelete && topicsOn;
  const applied = folders.context.labelsByConversation?.get(conversationId) ?? new Set<string>();
  const atLimit = folders.labels.length >= STAGE5_LIMITS.labelsPerWorkspace;

  async function toggleLabel(labelId: string) {
    setBusy(true);
    const ok = await folders.setLabel(conversationId, labelId, !applied.has(labelId));
    setBusy(false);
    if (!ok) toast.error(t('failed'));
  }

  async function createLabel(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await authFetch('/api/inbox/labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, color, ...(topics && topic ? { is_topic: true } : {}) }),
      });
      const body = (await res.json().catch(() => null)) as { code?: string; label?: { id: string } } | null;
      if (!res.ok) {
        toast.error(body?.code === 'name_taken' ? t('nameTaken') : body?.code === 'limit' ? t('limit') : t('failed'));
        return;
      }
      setName('');
      setTopic(false);
      if (body?.label?.id) await folders.setLabel(conversationId, body.label.id, true);
      // After the label is on the chat: a topic also takes the earlier one away.
      folders.reloadLabels();
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  }

  async function changeTopic(labelId: string, isTopic: boolean) {
    setBusy(true);
    const res = await authFetch(`/api/inbox/labels/${encodeURIComponent(labelId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_topic: isTopic }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) toast.error(t('failed'));
    folders.reloadLabels();
  }

  async function deleteLabel(labelId: string, labelName: string) {
    if (!(await confirm({ title: t('confirmDelete', { name: labelName }), confirmLabel: t('deleteAction'), destructive: true }))) return;
    setBusy(true);
    const res = await authFetch(`/api/inbox/labels/${encodeURIComponent(labelId)}`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res?.ok) toast.error(t('failed'));
    folders.reloadLabels();
  }

  const appliedLabels = folders.labels.filter((label) => applied.has(label.id));
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} aria-label={t('title')} data-support-area="inbox.contact-sidebar.labels">
      <summary className="studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold">
        <PanelIcon icon={Bookmark} tone="amber" />
        <h3>{t('title')}</h3>
        {appliedLabels.length > 0 && (
          <span className="bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] font-semibold tabular-nums">{appliedLabels.length}</span>
        )}
        <span className="flex-1" />
        {canEdit && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('add')}
            title={t('add')}
            aria-expanded={picking}
            onClick={(event) => {
              event.preventDefault();
              setOpen(true);
              setPicking((v) => !v);
            }}
            className="text-muted-foreground"
          >
            <Plus className="size-4" aria-hidden />
          </Button>
        )}
      </summary>
      <div className="mt-1 space-y-2">
      {/* Applied labels only: a chip here always means the label is on. */}
      {appliedLabels.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {appliedLabels.map((label) => (
            <li key={label.id} className="border-primary/40 bg-primary/10 text-foreground inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs">
              <LabelDot color={label.color} />
              <span className="max-w-32 truncate">{label.name}</span>
              {label.is_topic && <TopicMark label={t('topic')} />}
            </li>
          ))}
        </ul>
      ) : (
        !picking && (
        <p className="text-muted-foreground text-xs">
          {tSidebar('emptyLabels')}
          {canEdit && (
            <>
              {' · '}
              <button type="button" onClick={() => setPicking(true)} className="text-primary font-medium hover:underline">
                {tSidebar('emptyAdd')}
              </button>
            </>
          )}
        </p>
      )
      )}
      {canEdit && picking && (
        <div className="border-border space-y-2 rounded-xl border p-2">
          {folders.labels.length === 0 ? (
            <p className="text-muted-foreground text-xs">{t('empty')}</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5">
              {folders.labels.map((label) => {
                const on = applied.has(label.id);
                return (
                  <li key={label.id} className="flex items-center">
                    <button
                      type="button"
                      aria-pressed={on}
                      disabled={busy}
                      onClick={() => void toggleLabel(label.id)}
                      className={cn(
                        'focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs outline-none focus-visible:ring-2',
                        on ? 'border-primary/40 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted',
                      )}
                    >
                      <LabelDot color={label.color} />
                      <span className="max-w-32 truncate">{label.name}</span>
                      {label.is_topic && <TopicMark label={t('topic')} />}
                      {on && <Check className="size-3" aria-hidden />}
                    </button>
                    {managing && canDelete && (
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={t('deleteLabel', { name: label.name })}
                        title={t('deleteLabel', { name: label.name })}
                        onClick={() => void deleteLabel(label.id, label.name)}
                        className="text-muted-foreground hover:text-destructive focus-visible:ring-ring ms-0.5 rounded p-1 outline-none focus-visible:ring-2"
                      >
                        <Trash2 className="size-3" aria-hidden />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" aria-expanded={managing} onClick={() => setManaging((v) => !v)}>
            {t('manage')}
          </Button>
          {managing && topics && folders.labels.length > 0 && (
            <fieldset className="min-w-0 space-y-1" disabled={busy}>
              <legend className="text-xs font-medium">{t('topics')}</legend>
              <p className="text-muted-foreground text-xs">{t('topicHint')}</p>
              {folders.labels.map((label) => (
                <label key={label.id} className="flex min-h-9 cursor-pointer items-center gap-2 text-xs">
                  <LabelDot color={label.color} />
                  <span className="min-w-0 flex-1 break-words">{label.name}</span>
                  <Switch className="data-[unchecked]:bg-foreground/20" checked={label.is_topic === true} disabled={busy} aria-label={t('topicSwitch', { name: label.name })}
                    onCheckedChange={(on) => void changeTopic(label.id, on)} />
                </label>
              ))}
            </fieldset>
          )}
          {managing && (
            <form className="space-y-2" onSubmit={(event) => void createLabel(event)}>
              <Input
                value={name}
                maxLength={STAGE5_LIMITS.labelNameChars}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('name')}
                aria-label={t('name')}
                // Not turned off while saving: that would drop the focus out of the panel.
                readOnly={busy}
                disabled={atLimit}
                className="h-8 text-xs"
              />
              <fieldset className="flex flex-wrap gap-1.5" disabled={busy || atLimit}>
                <legend className="sr-only">{t('color')}</legend>
                {LABEL_COLORS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={color === option}
                    aria-label={t(`colors.${option}`)}
                    title={t(`colors.${option}`)}
                    onClick={() => setColor(option)}
                    className={cn(
                      'focus-visible:ring-ring flex h-6 w-6 items-center justify-center rounded-full border outline-none focus-visible:ring-2',
                      color === option ? 'border-foreground' : 'border-transparent',
                    )}
                  >
                    <LabelDot color={option} className="h-3 w-3" />
                  </button>
                ))}
              </fieldset>
              {topics && (
                <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1">{t('topicNew')}</span>
                  <Switch className="data-[unchecked]:bg-foreground/20" checked={topic} disabled={busy || atLimit} onCheckedChange={setTopic} aria-label={t('topicNew')} />
                </label>
              )}
              <Button type="submit" size="sm" className="h-7 gap-1 text-xs" disabled={busy || atLimit || !name.trim()}>
                <Plus className="size-3.5" aria-hidden />
                {t('add')}
              </Button>
              {atLimit && <p className="text-muted-foreground text-xs">{t('limit')}</p>}
            </form>
          )}
        </div>
      )}
      </div>
    </details>
  );
}

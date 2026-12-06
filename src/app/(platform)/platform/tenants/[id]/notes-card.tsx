'use client';

// Workspace overview: private staff notes (GET/POST /api/platform/tenants/:id/notes, DELETE .../notes/:noteId).
// Any console role reads and adds; only the author deletes their own. Staff text about the account only, never
// copied customer content; the workspace never sees these notes. Shown as plain text.

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformWorkspaceNoteView } from '@/types/platform';
import { platformApi, useErrorText, usePlatformData } from '../../../_components/platform-api';
import { CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, StatusMessage } from '../../../_components/console-ui';

const NOTE_MAX = 2000;
const ERRORS = ['invalid', 'not_found', 'unknown_account'] as const;

export function NotesCard({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.notes');
  const format = useFormatter();
  const errorText = useErrorText();
  const path = `/api/platform/tenants/${encodeURIComponent(accountId)}/notes`;
  const { data, error, retry, setData } = usePlatformData<{ notes: PlatformWorkspaceNoteView[] }>(path);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <CardSkeleton count={1} lines={3} />;
  const notes = data.notes;

  async function add(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const { note } = await platformApi<{ note: PlatformWorkspaceNoteView }>(path, { body: { body: body.trim() } });
      setData({ notes: [note, ...notes] });
      setBody('');
    } catch (e) {
      setMessage(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
    } finally {
      setBusy(false);
    }
  }

  async function remove(note: PlatformWorkspaceNoteView) {
    setBusy(true);
    setMessage(null);
    try {
      await platformApi(`${path}/${note.id}`, { method: 'DELETE', body: {} });
      setData({ notes: notes.filter((n) => n.id !== note.id) });
    } catch (e) {
      setMessage(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={t('title')} description={t('help')} testId="workspace-notes">
      <div className="flex flex-col gap-4">
        <form onSubmit={add} className="flex flex-col gap-1.5">
          <Label htmlFor="note-body">{t('label')}</Label>
          <Textarea id="note-body" maxLength={NOTE_MAX} value={body} aria-describedby="note-privacy" onChange={(e) => setBody(e.target.value)} />
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p id="note-privacy" className="text-footnote text-muted-foreground min-w-0 flex-1">{t('privacy')}</p>
            <span className="text-footnote text-muted-foreground tabular-nums">{t('count', { count: body.length, max: NOTE_MAX })}</span>
          </div>
          <div>
            <Button type="submit" variant="outline" disabled={busy || body.trim().length === 0}>{t('add')}</Button>
          </div>
        </form>
        {message && <StatusMessage tone="error">{message}</StatusMessage>}
        {notes.length === 0 ? <p className="text-callout text-muted-foreground">{t('empty')}</p> : (
          <ul className="divide-border border-border divide-y rounded-control border" data-testid="workspace-notes-list">
            {notes.map((note) => (
              <li key={note.id} className="flex flex-col gap-1 px-3 py-2.5" data-testid="workspace-note">
                <p className="text-callout text-foreground break-words whitespace-pre-wrap">{note.body}</p>
                <div className="text-footnote text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="break-all">{note.authorEmail}</span>
                  <span aria-hidden>·</span>
                  <ConsoleDate value={note.createdAt} time />
                  {note.mine && (
                    <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={busy} onClick={() => void remove(note)}
                      aria-label={t('deleteLabel', { date: format.dateTime(new Date(note.createdAt), { dateStyle: 'medium', timeStyle: 'short' }) })}>
                      <Trash2 className="size-4" aria-hidden />
                      {t('delete')}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </ConsoleSection>
  );
}

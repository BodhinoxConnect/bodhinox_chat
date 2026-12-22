'use client';

/** Writes or changes a card of words: a heading and plain text. */

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { MAX_NOTE, type DashboardCard } from '@/lib/analytics/explore/dashboard';
import { MAX_TITLE, Section, useLeaveGuard } from './editor-fields';

interface NoteEditorProps {
  /** Null closes the window. */
  card: DashboardCard | null;
  isNew: boolean;
  onSave: (card: DashboardCard) => void;
  onClose: () => void;
}

/** The card with its words, or null while there are none. */
export function withWords(card: DashboardCard, title: string, text: string): DashboardCard | null {
  const next = { ...card, title: title.trim(), note: text.trim() };
  return next.title || next.note ? next : null;
}

export function NoteEditor({ card, ...rest }: NoteEditorProps) {
  return card ? <Editor key={card.id} card={card} {...rest} /> : null;
}

function Editor({ card, isNew, onSave, onClose }: NoteEditorProps & { card: DashboardCard }) {
  const t = useTranslations('Analytics.builder.note');
  const te = useTranslations('Analytics.builder.editor');
  const id = useId();
  const [title, setTitle] = useState(card.title);
  const [text, setText] = useState(card.note ?? '');
  const [asking, setAsking] = useState(false);
  const dirty = title !== card.title || text !== (card.note ?? '');
  const next = withWords(card, title, text);
  useLeaveGuard(dirty);
  const requestClose = () => (dirty ? setAsking(true) : onClose());

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
        <DialogContent className="flex max-h-[94dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
          <DialogHeader className="shrink-0 border-b border-separator px-5 py-3.5">
            <DialogTitle className="text-[17px] font-semibold">{isNew ? t('newTitle') : t('editTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('description')}</DialogDescription>
          </DialogHeader>
          <div className="slim-scroll min-h-0 space-y-4 overflow-y-auto p-5">
            <Section title={<label htmlFor={`${id}-title`}>{t('heading')}</label>}>
              <Input id={`${id}-title`} value={title} maxLength={MAX_TITLE} autoComplete="off" onChange={(e) => setTitle(e.target.value)} />
            </Section>
            <Section title={<label htmlFor={`${id}-text`}>{t('text')}</label>}>
              {/* Long words scroll in their own box, not the window. */}
              <Textarea id={`${id}-text`} value={text} maxLength={MAX_NOTE} onChange={(e) => setText(e.target.value)} className="slim-scroll max-h-[40dvh] min-h-32" />
            </Section>
          </div>
          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end border-separator bg-transparent px-5 py-3 max-sm:[&>button]:flex-1">
            <Button type="button" variant="outline" onClick={requestClose}>{te('cancel')}</Button>
            <Button type="button" disabled={!next} onClick={() => { if (next) onSave(next); }}>{isNew ? t('add') : te('save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={asking} onOpenChange={setAsking} destructive title={te('discard.title')} body={t('discard')}
        cancelLabel={te('discard.keep')} confirmLabel={te('discard.confirm')} onConfirm={onClose} />
    </>
  );
}

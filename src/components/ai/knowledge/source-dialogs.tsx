'use client';

// Knowledge source dialogs (AI page, Knowledge tab):
//   SourceDialog (a sheet): add a website, a sitemap, an uploaded file, a question and
//     answer or typed text; or edit a Q&A pair or a text source.
//   SourceDetailDialog: view what a source holds (its pages, its text, or its
//     question and answer), with "Edit" for Q&A and text sources.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { FileText, FileUp, Globe, HelpCircle, Loader2, Network, Plus, Type, X } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { AppIcon } from '../kit/app-icon';
import { ROW_HAIRLINE } from '../kit/page-kit';
import { ACCEPTED_UPLOADS, kindKey, qaBody, sendsExact, tooLongForInstagram, UPLOAD_MAX_BYTES, type KnowledgeSourceView } from './source-view';

export type AddMode = 'website' | 'sitemap' | 'file' | 'qa' | 'text';
const MODES = [
  { mode: 'website', icon: Globe, tone: 'blue' }, { mode: 'sitemap', icon: Network, tone: 'indigo' }, { mode: 'file', icon: FileText, tone: 'orange' },
  { mode: 'qa', icon: HelpCircle, tone: 'green' }, { mode: 'text', icon: Type, tone: 'gray' },
] as const;
/** A row's own field: no box, its text at the end of the row like iOS. */
const inlineField = cn(groupedControl, 'min-w-0 flex-1 px-2 text-end');
const stackedField = cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2');
/** Other wordings of an exact answer's question, as the server allows. */
const MAX_ALTS = 5;
const EXTENSIONS = ['pdf', 'docx', 'txt', 'md'];

export type SourceDialogState =
  | { kind: 'add'; preset?: string }
  | { kind: 'edit'; source: KnowledgeSourceView; question?: string; answer?: string; title?: string; content?: string };

export function SourceDialog({ state, exactAvailable, onClose, onSaved }: {
  state: SourceDialogState;
  /** The server offers exact answers (ie-h). */
  exactAvailable: boolean;
  onClose: () => void;
  onSaved: (source: KnowledgeSourceView, message: string) => void;
}) {
  const t = useTranslations('AiStudio.knowledge');
  const tc = useTranslations('AiStudio.common');
  const tk = useTranslations('AiKnowledgeSources');
  const editing = state.kind === 'edit' ? state : null;
  const [mode, setMode] = useState<AddMode>(editing ? (editing.source.qa ? 'qa' : 'text') : state.kind === 'add' && state.preset ? 'qa' : 'website');
  const [url, setUrl] = useState('');
  const [name, setName] = useState(editing?.title ?? '');
  const [pageLimit, setPageLimit] = useState('50');
  const [file, setFile] = useState<File | null>(null);
  const [question, setQuestion] = useState(editing?.question ?? (state.kind === 'add' ? (state.preset ?? '').slice(0, 300) : ''));
  const [answer, setAnswer] = useState(editing?.answer ?? '');
  const [content, setContent] = useState(editing?.content ?? '');
  const [exact, setExact] = useState(editing?.source.exact_answer ?? false);
  const [alts, setAlts] = useState<string[]>(editing?.source.alt_questions ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = (key: string) => { setError(t(`add.errors.${key}`)); return false; };

  const submit = async () => {
    setError(null);
    let req: RequestInit & { path: string };
    if (mode === 'website' || mode === 'sitemap') {
      const raw = url.trim();
      if (!raw) return fail('url');
      try { new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return fail('url'); }
      const limit = Number(pageLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail('pageLimit');
      req = { path: '/api/ai/knowledge/sources', method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: mode, url: raw, ...(name.trim() ? { title: name.trim() } : {}), page_limit: limit }) };
    } else if (mode === 'file') {
      const ext = (file?.name.split('.').pop() ?? '').toLowerCase();
      if (!file) return fail('file');
      if (!EXTENSIONS.includes(ext)) return fail('fileType');
      if (file.size > UPLOAD_MAX_BYTES) return fail('fileSize');
      const form = new FormData();
      form.set('file', file);
      if (name.trim()) form.set('title', name.trim());
      req = { path: '/api/ai/knowledge/upload', method: 'POST', body: form };
    } else if (mode === 'qa') {
      if (!question.trim()) return fail('question');
      if (!answer.trim()) return fail('answer');
      const body = qaBody({ question, answer, exact, alts }, exactAvailable);
      req = editing
        ? { path: `/api/ai/knowledge/sources/${editing.source.id}`, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { path: '/api/ai/knowledge/sources', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'qa', ...body }) };
    } else {
      if (!name.trim()) return fail('title');
      if (!content.trim()) return fail('content');
      const body = { title: name.trim(), content: content.trim() };
      req = editing
        ? { path: `/api/ai/knowledge/sources/${editing.source.id}`, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { path: '/api/ai/knowledge/sources', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'text', ...body }) };
    }
    setBusy(true);
    try {
      const { path, ...init } = req;
      const res = await authFetch(path, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error ?? t('toasts.failed')); return false; }
      onSaved(data.source, editing ? t('toasts.saved') : data.truncated ? tk('uploadedTruncated') : t('toasts.added'));
      onClose();
      return true;
    } catch {
      setError(t('toasts.failed'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const title = editing ? (editing.source.qa ? t('add.editAnswerTitle') : t('add.editTextTitle')) : t('add.title');

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" size="md" className="gap-0 p-0">
        <SheetHeader className="border-b border-border/50 pr-12"><SheetTitle>{title}</SheetTitle></SheetHeader>
        <form className="flex min-h-0 flex-1 flex-col" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <div className="flex-1 space-y-5 overflow-y-auto bg-grouped p-4">
            {!editing && (
              <fieldset id="src-mode">
                <legend className="mb-1.5 px-4 text-footnote font-medium text-muted-foreground">{t('add.modeLabel')}</legend>
                <div className="grid grid-cols-3 rounded-group sm:grid-cols-5 border border-separator bg-grouped-surface p-1.5">
                  {MODES.map(({ mode: m, icon, tone }) => (
                    <label key={m} className="flex min-w-0 cursor-pointer flex-col items-center gap-1.5 rounded-control px-0.5 py-2.5 text-center text-footnote text-muted-foreground transition-colors duration-150 hover:bg-muted/60 has-checked:bg-primary-soft has-checked:font-medium has-checked:text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring">
                      <input type="radio" name="src-mode" value={m} checked={mode === m} className="sr-only" onChange={() => { setMode(m); setError(null); }} />
                      <AppIcon icon={icon} tone={tone} className="size-9 rounded-control [&_svg]:size-5" />
                      <span className="w-full leading-tight text-balance break-words">{t(`add.modes.${m}`)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {(mode === 'website' || mode === 'sitemap') && (
              <>
                <GroupedList footer={tk(mode === 'website' ? 'hints.website' : 'hints.sitemap')}>
                  <GroupedListField stacked label={t(mode === 'website' ? 'add.url' : 'add.sitemapUrl')} htmlFor="src-url">
                    <Input id="src-url" inputMode="url" autoComplete="off" maxLength={2048} value={url} onChange={(e) => setUrl(e.target.value)} className={stackedField}
                      placeholder={mode === 'website' ? 'https://yourshop.com/help' : 'https://yourshop.com/sitemap.xml'} />
                  </GroupedListField>
                </GroupedList>
                <GroupedList footer={t('add.nameHint')}>
                  <GroupedListField label={tk('fields.pageLimit')} htmlFor="src-limit">
                    <Input id="src-limit" type="number" min={1} max={500} value={pageLimit} onChange={(e) => setPageLimit(e.target.value)} className={cn(inlineField, 'max-w-28 tabular-nums')} />
                  </GroupedListField>
                  <GroupedListField label={t('add.name')} htmlFor="src-name">
                    <Input id="src-name" maxLength={300} value={name} onChange={(e) => setName(e.target.value)} placeholder={t('add.namePlaceholder')} className={inlineField} />
                  </GroupedListField>
                </GroupedList>
              </>
            )}
            {mode === 'file' && (
              <>
                <label className="relative flex cursor-pointer flex-col items-center gap-1.5 rounded-group border border-dashed border-foreground/25 bg-grouped-surface px-4 py-8 text-center text-muted-foreground transition-colors duration-150 focus-within:border-primary focus-within:bg-primary-soft hover:border-primary hover:bg-primary-soft">
                  <input type="file" accept={ACCEPTED_UPLOADS} className="absolute inset-0 size-full cursor-pointer opacity-0" aria-label={t('add.file')}
                    onChange={(e) => { setFile(e.target.files?.[0] ?? null); setError(null); }} />
                  <FileUp className="size-6 text-primary" aria-hidden />
                  <strong className="text-headline break-all text-foreground">{file ? file.name : t('add.file')}</strong>
                  <small className="text-footnote">{t('add.fileHint')}</small>
                </label>
                <GroupedList>
                  <GroupedListField label={tk('fields.titleOptional')} htmlFor="src-file-name">
                    <Input id="src-file-name" maxLength={300} value={name} onChange={(e) => setName(e.target.value)} className={inlineField} />
                  </GroupedListField>
                </GroupedList>
              </>
            )}
            {mode === 'qa' && (
              <GroupedList>
                <GroupedListField stacked label={t('add.question')} htmlFor="src-q">
                  <Input id="src-q" maxLength={300} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder={t('add.questionPlaceholder')} className={stackedField} />
                </GroupedListField>
                <GroupedListField stacked label={t('add.answer')} htmlFor="src-a">
                  <Textarea id="src-a" rows={6} maxLength={4000} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder={t('add.answerPlaceholder')} className={cn(stackedField, 'max-h-[45vh] min-h-32 resize-none')} />
                </GroupedListField>
              </GroupedList>
            )}
            {mode === 'qa' && exactAvailable && (
              <GroupedList footer={<>
                <span id="src-exact-hint" className="block">{t('add.exactHint')}</span>
                {exact && tooLongForInstagram(answer) && <span className="mt-1 block" role="status">{t('add.exactInstagramHint')}</span>}
              </>}>
                <GroupedListField label={t('add.exactLabel')} htmlFor="src-exact">
                  <Switch id="src-exact" checked={exact} onCheckedChange={setExact} aria-describedby="src-exact-hint" />
                </GroupedListField>
              </GroupedList>
            )}
            {mode === 'qa' && exactAvailable && exact && (
              <div className="space-y-2" role="group" aria-labelledby="src-alts-label">
                <p id="src-alts-label" className="px-4 text-footnote font-medium text-muted-foreground">{t('add.altLabel')}</p>
                {alts.length > 0 && (
                  <GroupedList>
                    {alts.map((alt, i) => (
                      <div key={i} className={cn(ROW_HAIRLINE, 'flex min-h-11 items-center gap-2 ps-4 pe-1')}>
                        <Input maxLength={300} value={alt} aria-label={`${t('add.altLabel')} ${i + 1}`} placeholder={t('add.altPlaceholder')} className={cn(groupedControl, '-ms-2 min-w-0 flex-1 px-2')}
                          onChange={(e) => setAlts((all) => all.map((a, j) => (j === i ? e.target.value : a)))} />
                        <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={`${t('add.altRemove')} ${i + 1}`}
                          onClick={() => setAlts((all) => all.filter((_, j) => j !== i))}>
                          <X className="size-4" aria-hidden />
                        </Button>
                      </div>
                    ))}
                  </GroupedList>
                )}
                <Button type="button" variant="outline" size="sm" disabled={alts.length >= MAX_ALTS} onClick={() => setAlts((all) => [...all, ''])}>
                  <Plus className="size-4" aria-hidden />{t('add.altAdd')}
                </Button>
              </div>
            )}
            {mode === 'text' && (
              <GroupedList>
                <GroupedListField stacked label={t('add.textTitle')} htmlFor="src-title">
                  <Input id="src-title" maxLength={300} value={name} onChange={(e) => setName(e.target.value)} className={stackedField} />
                </GroupedListField>
                <GroupedListField stacked label={t('add.textContent')} htmlFor="src-content">
                  <Textarea id="src-content" rows={9} maxLength={100_000} value={content} onChange={(e) => setContent(e.target.value)} className={cn(stackedField, 'max-h-[45vh] min-h-52 resize-none')} />
                </GroupedListField>
              </GroupedList>
            )}
            {error && <p className="px-4 text-subhead font-medium text-destructive" role="alert">{error}</p>}
          </div>
          <SheetFooter className="flex-row justify-end border-t border-border/50">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>{tc('cancel')}</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{editing ? t('add.save') : t('add.submit')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

interface Detail {
  pages: { id: string; title: string; source_url: string | null }[];
  content: { kind: 'text'; text: string; truncated: boolean } | { kind: 'qa'; question: string; answer: string } | null;
}

export function SourceDetailDialog({ source, canEdit, exactAvailable, onClose, onEdit }: {
  source: KnowledgeSourceView;
  canEdit: boolean;
  exactAvailable: boolean;
  onClose: () => void;
  onEdit: (state: SourceDialogState) => void;
}) {
  const t = useTranslations('AiStudio.knowledge');
  const tc = useTranslations('AiStudio.common');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [failed, setFailed] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    authFetch(`/api/ai/knowledge/sources/${source.id}`, { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); setDetail(await res.json()); })
      .catch(() => setFailed(true));
  }, [source.id]);

  const editable = canEdit && source.kind === 'text' && detail?.content && !(detail.content.kind === 'text' && detail.content.truncated);
  const edit = () => {
    if (!detail?.content) return;
    onEdit(detail.content.kind === 'qa'
      ? { kind: 'edit', source, question: detail.content.question, answer: detail.content.answer }
      : { kind: 'edit', source, title: source.title, content: detail.content.text });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-xl">
        <DialogHeader><DialogTitle className="pr-8 break-words">{source.title}</DialogTitle></DialogHeader>
        <GroupedList>
          <InfoRow label={t('cols.type')}>{t(`kind.${kindKey(source, exactAvailable)}`)}</InfoRow>
          <InfoRow label={t('cols.status')}><span className={cn(source.status === 'failed' && 'text-destructive')}>{t(`status.${source.status}`)}</span></InfoRow>
          <InfoRow label={t('cols.updated')}>{source.last_crawled_at ? format.relativeTime(new Date(source.last_crawled_at), now) : t('detail.never')}</InfoRow>
          {source.url && <InfoRow label={t('add.url')}><span className="break-all">{source.url}</span></InfoRow>}
        </GroupedList>
        {failed && <p className="text-sm text-destructive">{t('toasts.failed')}</p>}
        {!detail && !failed && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={tc('loading')} />}
        {detail?.content?.kind === 'qa' && (
          <div className="space-y-1.5 px-1">
            <h3 className="text-headline break-words">{detail.content.question}</h3>
            <p className="text-body leading-relaxed break-words whitespace-pre-wrap">{detail.content.answer}</p>
          </div>
        )}
        {exactAvailable && source.exact_answer && (
          <div className="space-y-1.5 text-[13px]">
            <p className="text-xs text-muted-foreground">{t(sendsExact(source) ? 'detail.exactNote' : 'detail.exactUnused')}</p>
            {!!source.alt_questions?.length && (
              <>
                <h3 className="text-sm font-medium">{t('detail.altTitle')}</h3>
                <ul className="list-disc space-y-0.5 pl-5">
                  {source.alt_questions.map((alt) => <li key={alt} className="break-words">{alt}</li>)}
                </ul>
              </>
            )}
          </div>
        )}
        {detail?.content?.kind === 'text' && (
          <GroupedList footer={detail.content.truncated ? t('detail.truncated') : undefined}>
            <p className="max-h-[40vh] overflow-y-auto px-4 py-3 text-body leading-relaxed break-words whitespace-pre-wrap">{detail.content.text}</p>
          </GroupedList>
        )}
        {detail && !detail.content && (
          detail.pages.length ? (
            <GroupedList header={t('detail.pages', { count: detail.pages.length })}>
              <ul className="max-h-[40vh] overflow-y-auto">
                {detail.pages.map((p) => (
                  <li key={p.id} className={cn(ROW_HAIRLINE, 'min-w-0 px-4 py-2.5')}>
                    <span className="block truncate text-body">{p.title}</span>
                    {p.source_url && <span className="block truncate text-footnote text-muted-foreground">{p.source_url}</span>}
                  </li>
                ))}
              </ul>
            </GroupedList>
          ) : <p className="text-body text-muted-foreground">{t('detail.noPreview')}</p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{t('detail.close')}</Button>
          {editable && <Button type="button" onClick={edit}>{source.qa ? t('menu.editAnswer') : t('menu.editText')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A fact about the source: its name at the start, the value at the end (long addresses wrap). */
function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={cn(ROW_HAIRLINE, 'flex min-h-11 items-center justify-between gap-6 px-4 py-2 text-body')}>
      <span className="shrink-0">{label}</span>
      <span className="min-w-0 text-end text-muted-foreground">{children}</span>
    </div>
  );
}

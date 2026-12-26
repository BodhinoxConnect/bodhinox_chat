'use client';

// A01 (231): the photos, videos, documents and voice notes of one chat, page by page from the server.
import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, FolderOpen, ImageOff, Loader2, MessageSquareText, Play, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useMediaBlobUrl } from '@/hooks/use-media-blob-url';
import { useFormatter } from '@/lib/format/use-formatter';
import type { MediaKind } from '@/lib/inbox/media-library';
import { cn } from '@/lib/utils';
import { MediaLightbox } from '../media-lightbox';
import { useVoicePlayer, VoiceNotePlayer } from '../voice-player';
import { fetchChatFiles, filesGallery, type ChatFile } from './chat-tools-api';
import { ToolPanel } from './tool-panel';

const KINDS: readonly MediaKind[] = ['image', 'video', 'document', 'audio'];
const DEBOUNCE_MS = 350;
type Loaded = { key: string; files: ChatFile[]; cursor: string | null; status: 'ready' | 'error'; moreFailed?: boolean };

export function FilesPanel({ conversationId, revision = 0, contactLabel, onShowInChat, onClose }: {
  conversationId: string;
  /** Grows when a message of the chat was hidden or deleted: the files are read again. */
  revision?: number;
  contactLabel: string;
  onShowInChat: (messageId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tSearch = useTranslations('InboxSearch');
  const tUi = useTranslations('UiPrimitives');
  const [kind, setKind] = useState<MediaKind>('image');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [retry, setRetry] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const key = `${kind}|${query}`;
  const page = loaded?.key === key ? loaded : null;
  const gallery = useMemo(() => filesGallery(page?.files ?? [], conversationId), [page, conversationId]);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  // A new tab or name starts from the first page and drops whatever was still on its way.
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    fetchChatFiles(conversationId, kind, query, null, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setLoaded({ key, files: next.files, cursor: next.next_cursor, status: 'ready' });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ key, files: [], cursor: null, status: 'error' });
      });
    return () => controller.abort();
  }, [conversationId, kind, query, key, retry, revision]);

  const loadMore = async () => {
    const controller = request.current;
    if (!page?.cursor || loadingMore || !controller) return;
    setLoadingMore(true);
    try {
      const next = await fetchChatFiles(conversationId, kind, query, page.cursor, controller.signal);
      if (!controller.signal.aborted) setLoaded({ key, files: [...page.files, ...next.files], cursor: next.next_cursor, status: 'ready' });
    } catch {
      if (!controller.signal.aborted) setLoaded({ ...page, moreFailed: true });
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <ToolPanel name="files" title={t('files.title')} onClose={onClose}>
      <div className="shrink-0 space-y-2 px-4 pb-3">
        <SegmentedControl
          size="sm"
          aria-label={t('files.kinds')}
          // Narrower choices, so all four fit the panel's width.
          className="[&_[role=radio]]:px-2"
          value={kind}
          onValueChange={setKind}
          options={KINDS.map((value) => ({ value, label: t(`files.${value}`) }))}
        />
        <label className="border-border bg-background focus-within:ring-ring/50 flex h-9 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2 pointer-coarse:h-11">
          <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <input
            type="search"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={t('files.search')}
            aria-label={t('files.search')}
            maxLength={100}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none! pointer-coarse:text-base"
          />
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4" aria-busy={!page}>
        {!page && (
          <p role="status" className="flex justify-center py-10">
            <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
            <span className="sr-only">{tUi('loading')}</span>
          </p>
        )}
        {page?.status === 'error' && <InlineError onRetry={() => { setLoaded(null); setRetry((n) => n + 1); }} />}
        {page?.status === 'ready' && page.files.length === 0 && <EmptyState icon={FolderOpen} title={t(query ? 'files.noMatch' : 'files.empty')} />}
        {page && page.files.length > 0 && (
          <ul className={cn(kind === 'image' || kind === 'video' ? 'grid grid-cols-3 gap-2' : 'space-y-2')}>
            {page.files.map((file) => (
              <FileItem key={file.message_id} file={file} conversationId={conversationId} onView={() => setViewing(file.message_id)} onShowInChat={() => onShowInChat(file.message_id)} />
            ))}
          </ul>
        )}
        {page?.cursor && (
          <div className="flex flex-col items-center gap-2 pt-3">
            {page.moreFailed && <p role="alert" className="text-destructive text-center text-xs">{tUi('loadFailed')}</p>}
            <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {tSearch('loadMore')}
            </Button>
          </div>
        )}
      </div>
      <MediaLightbox items={gallery} activeId={viewing} onActiveIdChange={setViewing} contactLabel={contactLabel} />
    </ToolPanel>
  );
}

const SHOW = 'text-primary inline-flex items-center gap-1 rounded-md text-[11px] font-medium hover:underline focus-visible:outline-2 pointer-coarse:min-h-11';

function FileItem({ file, conversationId, onView, onShowInChat }: { file: ChatFile; conversationId: string; onView: () => void; onShowInChat: () => void }) {
  const player = useVoicePlayer();
  const t = useTranslations('ChatTools');
  const tBubble = useTranslations('Inbox.bubble');
  const format = useFormatter();
  const date = format.dateTime(new Date(file.created_at), { dateStyle: 'medium' });
  const kindName = tBubble(({ image: 'photo', video: 'video', document: 'document', audio: 'audio' } as const)[file.kind]);
  const name = file.name || file.caption || kindName;
  const show = (
    <button type="button" onClick={onShowInChat} aria-label={`${t('files.showInChat')}: ${name}, ${date}`} className={SHOW}>
      <MessageSquareText className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{t('files.showInChat')}</span>
    </button>
  );
  const deleted = file.deleted && <span className="text-muted-foreground block text-[11px] italic">{tBubble('deletedByCustomerKept')}</span>;
  if (file.kind === 'image' || file.kind === 'video') {
    return (
      <li className="min-w-0">
        <button
          type="button"
          onClick={onView}
          aria-label={`${name}, ${date}`}
          title={file.name ?? undefined}
          className="bg-muted block aspect-square w-full overflow-hidden rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {file.kind === 'image' ? <Thumbnail url={file.media_url} /> : (
            <span className="text-muted-foreground flex size-full flex-col items-center justify-center gap-1 text-[11px]">
              <Play className="size-6" aria-hidden />
              <span className="max-w-full truncate px-1">{file.name ?? date}</span>
            </span>
          )}
        </button>
        {deleted}
        {show}
      </li>
    );
  }
  return (
    <li className="border-border rounded-xl border p-2.5">
      {file.kind === 'document' ? (
        <a href={file.media_url} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-2 text-[13px] font-medium hover:underline">
          <FileText className="text-muted-foreground size-5 shrink-0" aria-hidden />
          <bdi className="min-w-0 truncate">{name}</bdi>
        </a>
      ) : (
        <>
          {file.name && <bdi className="block truncate text-[13px] font-medium">{file.name}</bdi>}
          {/* preload none: a page of voice notes loads nothing until one is played. */}
          {player ? (
            <VoiceNotePlayer
              player={player}
              note={{ id: file.message_id, conversationId, url: file.media_url, marked: file.deleted }}
              label={`${name}, ${date}`}
              preload="none"
              className="w-full"
            />
          ) : (
            <audio src={file.media_url} controls preload="none" aria-label={`${name}, ${date}`} className="h-9 w-full" />
          )}
        </>
      )}
      {deleted}
      <span className="text-muted-foreground mt-1 flex items-center justify-between gap-2 text-[11px]">
        {date}
        {show}
      </span>
    </li>
  );
}

function Thumbnail({ url }: { url: string }) {
  const { src, status } = useMediaBlobUrl(url);
  const [broken, setBroken] = useState(false);
  if (status === 'error' || broken)
    return <span className="flex size-full items-center justify-center"><ImageOff className="text-muted-foreground size-5" aria-hidden /></span>;
  // eslint-disable-next-line @next/next/no-img-element -- a signed-in file route, as the bubble's photo
  return src ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setBroken(true)} /> : null;
}

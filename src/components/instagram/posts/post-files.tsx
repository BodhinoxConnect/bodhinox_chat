'use client';

// The files of an Instagram post in the editor: uploaded one after the other with progress and Stop, or copied from the media
// library; in a carousel they can be put in order. Pictures of a feed post have an alt text.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Film, Image as ImageIcon, Images, Upload, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { MediaPicker, type PickedMedia } from '@/components/inbox/media-library/media-picker';
import { moveFile } from '@/components/settings/quick-reply-files-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  copyFromLibrary, fileKindOf, fileType, kindTakes, POST_ACCEPT, POST_LIMITS, postFileUrl, uploadPostFile, uploadProblem,
  type FileKind, type PostKind, type PostView, type UploadedFile,
} from './post-api';
import { usePostTexts } from './post-texts';

export interface DraftFile {
  /** Stays the same while the file is uploaded and moved. */
  key: string;
  /** Null until it is stored. */
  id: string | null;
  name: string;
  mediaKind: FileKind;
  width: number | null;
  height: number | null;
  altText: string;
  src: string | null;
  /** 0 to 1 while it is uploaded; null while it is copied from the library, and once it is stored. */
  progress: number | null;
}

/** The stored files of a post as the editor's rows. A stored file has no name: its place names it. */
export const draftFiles = (files: PostView['files']): DraftFile[] => files.map((file) => ({
  key: file.id, id: file.id, name: '', mediaKind: file.mediaKind, width: file.width, height: file.height, altText: file.altText ?? '', src: postFileUrl(file.id), progress: null,
}));

export const maxFiles = (kind: PostKind): number => (kind === 'carousel' ? POST_LIMITS.carouselMax : 1);

export interface FileProblem { name: string; code: string }

export function usePostFiles(initial: DraftFile[], kind: PostKind) {
  const [files, setFiles] = useState(initial);
  const [problems, setProblems] = useState<FileProblem[]>([]);
  const running = useRef(new Map<string, AbortController>());
  const urls = useRef<string[]>([]);
  const made = useRef(0);
  useEffect(() => {
    const [uploads, blobs] = [running.current, urls.current];
    return () => {
      for (const upload of uploads.values()) upload.abort();
      for (const url of blobs.splice(0)) URL.revokeObjectURL(url);
    };
  }, []);

  const patch = useCallback((key: string, change: Partial<DraftFile>) =>
    setFiles((list) => list.map((file) => (file.key === key ? { ...file, ...change } : file))), []);
  const remove = useCallback((key: string) => {
    running.current.get(key)?.abort();
    running.current.delete(key);
    setFiles((list) => list.filter((file) => file.key !== key));
  }, []);
  const settle = (key: string, name: string, answer: { ok: true; data: { media: UploadedFile } } | { ok: false; code: string }) => {
    running.current.delete(key);
    if (answer.ok) {
      const { id, mediaKind, width, height } = answer.data.media;
      patch(key, { id, mediaKind, width, height, progress: null });
    } else {
      setFiles((list) => list.filter((file) => file.key !== key));
      setProblems((list) => [...list, { name, code: answer.code }]);
    }
  };

  const add = async (chosen: File[]) => {
    const room = maxFiles(kind) - files.length;
    const refused: FileProblem[] = [];
    const queue: { file: File; draft: DraftFile; upload: AbortController }[] = [];
    for (const file of chosen) {
      const code = uploadProblem(kind, file) ?? (queue.length >= room ? 'file_count' : null);
      if (code) {
        refused.push({ name: file.name, code });
        continue;
      }
      const src = URL.createObjectURL(file);
      urls.current.push(src);
      const draft: DraftFile = {
        key: `new-${++made.current}`, id: null, name: file.name, mediaKind: fileKindOf(fileType(file)) ?? 'picture', width: null, height: null, altText: '', src, progress: 0,
      };
      const upload = new AbortController();
      running.current.set(draft.key, upload);
      queue.push({ file, draft, upload });
    }
    setProblems(refused);
    if (!queue.length) return;
    setFiles((list) => [...list, ...queue.map(({ draft }) => draft)]);
    for (const { file, draft, upload } of queue) {
      if (upload.signal.aborted) continue;
      const answer = await uploadPostFile(file, { signal: upload.signal, onProgress: (progress) => patch(draft.key, { progress }) });
      if (!upload.signal.aborted) settle(draft.key, file.name, answer);
    }
  };

  const addFromLibrary = async (media: PickedMedia) => {
    const mediaKind = fileKindOf(media.content_type);
    const code = !mediaKind ? 'unsupported_type' : !kindTakes(kind, mediaKind) ? 'file_kind' : files.length >= maxFiles(kind) ? 'file_count' : null;
    setProblems(code ? [{ name: media.filename, code }] : []);
    if (code || !mediaKind) return;
    const key = `new-${++made.current}`;
    const upload = new AbortController();
    running.current.set(key, upload);
    setFiles((list) => [...list, { key, id: null, name: media.filename, mediaKind, width: null, height: null, altText: '', src: media.url, progress: null }]);
    const answer = await copyFromLibrary(media.id);
    if (!upload.signal.aborted) settle(key, media.filename, answer);
  };

  return { files, problems, add, addFromLibrary, remove, patch, setFiles, uploading: files.some((file) => file.id === null) };
}

/** A small picture of a file; an icon once the file is gone. A video shows its first moment. */
export function FileThumb({ src, mediaKind, className }: { src: string | null; mediaKind: FileKind; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  const Icon = mediaKind === 'video' ? Film : ImageIcon;
  const shown = src && broken !== src;
  return (
    <span className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground', className)}>
      {!shown ? <Icon className="size-5" aria-hidden />
        : mediaKind === 'video'
          ? <video src={`${src}#t=0.1`} muted playsInline preload="metadata" aria-hidden tabIndex={-1} onError={() => setBroken(src)} className="size-full object-cover" />
          // A private file of this workspace, or the one just chosen (blob:).
          // eslint-disable-next-line @next/next/no-img-element
          : <img src={src} alt="" loading="lazy" onError={() => setBroken(src)} className="size-full object-cover" />}
    </span>
  );
}

const ROW_BUTTON = 'size-11 shrink-0 aria-disabled:opacity-40 sm:size-9';

export function PostFilesField({ kind, files, problems, disabled = false, onAdd, onPick, onRemove, onMove, onAltText }: {
  kind: PostKind;
  files: DraftFile[];
  problems: FileProblem[];
  disabled?: boolean;
  onAdd: (files: File[]) => void;
  onPick: (media: PickedMedia) => void;
  onRemove: (key: string) => void;
  onMove: (files: DraftFile[]) => void;
  onAltText: (key: string, text: string) => void;
}) {
  const t = useTranslations('InstagramPosts.files');
  const texts = usePostTexts();
  const [picking, setPicking] = useState(false);
  const [moved, setMoved] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const full = files.length >= maxFiles(kind);
  const nameOf = (file: DraftFile, index: number) => file.name || t('unnamed', { position: index + 1 });

  const move = (index: number, by: -1 | 1) => {
    const next = moveFile(files, index, by);
    if (next === files) return;
    onMove(next);
    setMoved(t('moved', { name: nameOf(files[index], index), position: index + by + 1, count: files.length }));
  };
  const remove = (key: string) => {
    onRemove(key);
    // The button that had the focus is gone.
    uploadButton.current?.focus();
  };

  return (
    <div role="group" aria-label={t('title')} className="space-y-2" data-testid="post-files">
      <p className="text-[13px] font-medium" aria-hidden>{t('title')}</p>
      {files.length > 0 && (
        <ul aria-label={t('title')} className="divide-y divide-separator rounded-xl border border-separator">
          {files.map((file, index) => {
            const name = nameOf(file, index);
            const waiting = file.id === null;
            return (
              <li key={file.key} className="space-y-2 p-2">
                <div className="flex items-center gap-1">
                  <FileThumb src={file.src} mediaKind={file.mediaKind} className="me-2 size-12" />
                  <span className="min-w-0 flex-1">
                    <span dir="auto" title={name} className="block w-fit max-w-full truncate text-sm">{name}</span>
                    {waiting && (
                      <span className="block text-xs text-muted-foreground">
                        {file.progress === null ? t('copying') : t('uploading', { percent: Math.round(file.progress * 100) })}
                      </span>
                    )}
                  </span>
                  {kind === 'carousel' && files.length > 1 && (
                    <>
                      {/* aria-disabled, not disabled: the focus stays on the button that moved the file to an end. */}
                      <Button type="button" variant="ghost" size="icon" className={ROW_BUTTON} disabled={disabled} aria-disabled={index === 0}
                        aria-label={t('up', { name })} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
                      <Button type="button" variant="ghost" size="icon" className={ROW_BUTTON} disabled={disabled} aria-disabled={index === files.length - 1}
                        aria-label={t('down', { name })} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
                    </>
                  )}
                  <Button type="button" variant="ghost" size="icon" className={ROW_BUTTON} disabled={disabled}
                    aria-label={waiting ? t('stop', { name }) : t('remove', { name })} onClick={() => remove(file.key)}><X className="size-4" /></Button>
                </div>
                {waiting && file.progress !== null && (
                  <div role="progressbar" aria-label={t('progress', { name })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(file.progress * 100)}
                    className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${file.progress * 100}%` }} />
                  </div>
                )}
                {file.mediaKind === 'picture' && kind !== 'story' && (
                  <Input value={file.altText} className="text-ellipsis" disabled={disabled} aria-label={t('altTextFor', { name })} placeholder={t('altText')}
                    aria-invalid={file.altText.trim().length > POST_LIMITS.altText || undefined}
                    onChange={(event) => onAltText(file.key, event.target.value)} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button ref={uploadButton} type="button" variant="outline" className="min-h-11 aria-disabled:opacity-50 sm:min-h-9" disabled={disabled} aria-disabled={full}
          onClick={() => !full && input.current?.click()}><Upload className="size-4" aria-hidden />{t('upload')}</Button>
        <Button type="button" variant="outline" className="min-h-11 aria-disabled:opacity-50 sm:min-h-9" disabled={disabled} aria-disabled={full}
          onClick={() => !full && setPicking(true)}><Images className="size-4" aria-hidden />{t('library')}</Button>
      </div>
      <input ref={input} type="file" hidden data-testid="post-file-input" accept={POST_ACCEPT} multiple={kind === 'carousel'}
        onChange={(event) => {
          const chosen = [...(event.target.files ?? [])];
          // The same file can be chosen again.
          event.target.value = '';
          if (chosen.length) onAdd(chosen);
        }} />
      <p className="text-xs text-muted-foreground">{t(`hint.${kind}`)}</p>
      {problems.length > 0 && (
        <ul role="alert" className="space-y-1 text-xs text-destructive">
          {problems.map((problem, index) => <li key={index} className="break-words">{t('problem', { name: problem.name, reason: texts.error(problem.code) })}</li>)}
        </ul>
      )}
      <p role="status" className="sr-only">{moved}</p>
      <MediaPicker open={picking} onOpenChange={setPicking} onPick={onPick} initialKind={kind === 'picture' ? 'image' : kind === 'reel' ? 'video' : 'all'} />
    </div>
  );
}

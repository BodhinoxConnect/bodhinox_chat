'use client';

// The post on a phone, drawn from the form's own values: a guide to how it looks, not Instagram's exact picture.
import { Bookmark, Heart, Image as ImageIcon, MessageCircle, Send } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Handset } from '@/components/flows/phone-frame';
import { cn } from '@/lib/utils';
import type { FileKind, PostKind } from './post-api';

export interface PreviewFile { key: string; src: string | null; mediaKind: FileKind; altText: string }

function Media({ file }: { file?: PreviewFile }) {
  if (!file?.src) return <span className="flex size-full items-center justify-center text-muted-foreground"><ImageIcon className="size-8" aria-hidden /></span>;
  return file.mediaKind === 'video'
    ? <video src={`${file.src}#t=0.1`} muted playsInline preload="metadata" aria-hidden tabIndex={-1} className="size-full object-cover" />
    // A private file of this workspace, or the one just chosen (blob:).
    // eslint-disable-next-line @next/next/no-img-element
    : <img src={file.src} alt={file.altText} className="size-full object-cover" />;
}

export function PostPreview({ kind, username, caption, files }: { kind: PostKind; username: string; caption: string; files: PreviewFile[] }) {
  const t = useTranslations('InstagramPosts.preview');
  const full = kind === 'reel' || kind === 'story';
  const avatar = <span aria-hidden className={cn('flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold', full ? 'bg-white/25' : 'bg-primary/15 text-primary')}>{username.slice(0, 1).toUpperCase()}</span>;
  return (
    <figure data-testid="post-preview" aria-label={t('title')} className="space-y-2 md:sticky md:top-0 md:self-start">
      {full ? (
        <Handset channel="instagram" bar="bg-black text-white" className="mx-auto w-[248px]">
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl bg-neutral-900 text-[13px] text-white">
            <div className="absolute inset-0">{<Media file={files[0]} />}</div>
            <div className={cn('absolute inset-x-0 p-3', kind === 'story' ? 'top-0 bg-gradient-to-b from-black/60 to-transparent pb-6' : 'bottom-0 space-y-1.5 bg-gradient-to-t from-black/75 to-transparent pt-10')}>
              <span className="flex items-center gap-2">{avatar}<span className="truncate font-semibold">{username}</span></span>
              {kind === 'reel' && caption && <p dir="auto" className="line-clamp-2 [overflow-wrap:anywhere]">{caption}</p>}
            </div>
          </div>
        </Handset>
      ) : (
        <Handset channel="instagram" bar="bg-card text-foreground" className="mx-auto w-[248px]">
          <div tabIndex={0} role="group" aria-label={t('title')} className="slim-scroll min-h-0 flex-1 overflow-y-auto border-t border-border bg-card text-[13px] text-foreground">
            <div className="flex items-center gap-2 px-3 py-2">{avatar}<span className="truncate font-semibold">{username}</span></div>
            {/* A carousel moves sideways, as on Instagram; every picture is cut to one shape there. */}
            <div className="slim-scroll flex aspect-square w-full snap-x snap-mandatory overflow-x-auto bg-muted">
              {(files.length ? files : [undefined]).map((file, index) => <div key={file?.key ?? index} className="size-full shrink-0 snap-center"><Media file={file} /></div>)}
            </div>
            {files.length > 1 && <p className="pt-1.5 text-center text-xs text-muted-foreground">{t('count', { count: files.length })}</p>}
            <div aria-hidden className="flex items-center gap-3 px-3 py-2"><Heart className="size-[18px]" /><MessageCircle className="size-[18px]" /><Send className="size-[18px]" /><Bookmark className="ms-auto size-[18px]" /></div>
            <p dir="auto" className="px-3 pb-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
              <span className="font-semibold">{username}</span>{' '}{caption || <span className="text-muted-foreground">{t('noCaption')}</span>}
            </p>
          </div>
        </Handset>
      )}
      <figcaption className="text-center text-xs text-muted-foreground">{t('note')}</figcaption>
    </figure>
  );
}

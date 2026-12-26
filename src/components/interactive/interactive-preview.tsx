'use client';

import {
  List,
  Reply,
  ExternalLink,
  FileText,
  MapPin,
  Workflow,
} from 'lucide-react';
import { FormattedText } from '@/components/inbox/chat-tools/formatted-text';
import { cn } from '@/lib/utils';
import type {
  InteractiveListPayload,
  InteractiveMessagePayload,
  InteractiveMedia,
} from '@/lib/whatsapp/interactive';

/**
 * WhatsApp-style read-only render of an interactive message. Used both
 * in the builder's live preview and by the inbox message bubble so a
 * sent buttons/list message shows the same way it does on the phone.
 *
 * Purely presentational — the buttons/rows are not clickable here (the
 * customer taps them on their own device). Kept namespace-free so it can
 * be dropped into the composer, the automation builder, and the
 * quick-replies manager without namespace coupling: the three fallback
 * labels shown for empty fields default to plain English, and a host
 * that has a translator can pass its own via `labels`.
 */
export interface InteractivePreviewLabels {
  /** Shown in place of an empty body. */
  body?: string;
  /** Shown in place of an untitled reply button. */
  button?: string;
  /** Shown in place of an empty list button label. */
  menu?: string;
  link?: string;
  automation?: string;
  flow?: string;
  location?: string;
  file?: string;
  image?: string;
  video?: string;
}

export function InteractivePreview({
  payload,
  className,
  labels,
  targetNames,
  showPrelude = true,
}: {
  payload: InteractiveMessagePayload;
  className?: string;
  labels?: InteractivePreviewLabels;
  targetNames?: Record<string, string>;
  /** Hide attachments already rendered as separate rows in the inbox. */
  showPrelude?: boolean;
}) {
  const bodyLabel = labels?.body ?? 'Message body…';
  const buttonLabel = labels?.button ?? 'Button';
  const menuLabel = labels?.menu ?? 'Menu';
  const separateMedia =
    payload.media &&
    (payload.kind === 'list' || payload.media.type === 'location');
  return (
    <div className="flex w-full max-w-[260px] flex-col gap-2">
      {showPrelude && separateMedia && (
        <MediaPreview media={payload.media!} labels={labels} />
      )}
      <div
        className={cn(
          'bg-card text-foreground ring-border w-full max-w-[260px] overflow-hidden rounded-lg shadow-sm ring-1',
          className
        )}
      >
        {payload.media && !separateMedia && (
          <MediaPreview media={payload.media} labels={labels} />
        )}
        <div className="px-3 py-2">
          {payload.header && (!payload.media || separateMedia) ? (
            <p className="mb-1 text-sm font-semibold break-words">
              {payload.header}
            </p>
          ) : null}
          <p className="text-sm break-words whitespace-pre-wrap">
            {payload.body ? <FormattedText text={payload.body} /> : (
              <span className="text-muted-foreground">{bodyLabel}</span>
            )}
          </p>
          {payload.footer ? (
            <p className="text-muted-foreground mt-1 text-[11px] break-words">
              {payload.footer}
            </p>
          ) : null}
        </div>

        {payload.kind === 'buttons' ? (
          <div className="border-border flex flex-col border-t">
            {payload.buttons.map((b, i) => (
              <button
                key={b.id || i}
                type="button"
                disabled
                className="border-border text-primary flex items-center justify-center gap-1.5 border-t py-2 text-sm font-medium first:border-t-0"
              >
                {b.action?.type === 'url' ? (
                  <ExternalLink className="h-3.5 w-3.5" />
                ) : b.action ? (
                  <Workflow className="h-3.5 w-3.5" />
                ) : (
                  <Reply className="h-3.5 w-3.5" />
                )}
                <span className="truncate">{b.title || buttonLabel}</span>
                {b.action && (
                  <span className="text-muted-foreground truncate text-[10px] font-normal">
                    {b.action.type === 'url'
                      ? (labels?.link ?? 'Open link')
                      : (targetNames?.[
                          `${b.action.type}:${b.action.targetId}`
                        ] ??
                        (b.action.type === 'flow'
                          ? (labels?.flow ?? 'Flow')
                          : (labels?.automation ?? 'Automation')))}
                  </span>
                )}
              </button>
            ))}
          </div>
        ) : (
          <button
            type="button"
            disabled
            className="border-border text-primary flex w-full items-center justify-center gap-1.5 border-t py-2 text-sm font-medium"
          >
            <List className="h-3.5 w-3.5" />
            <span className="truncate">
              {payload.button_label || menuLabel}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

function MediaPreview({
  media,
  labels,
}: {
  media: InteractiveMedia;
  labels?: InteractivePreviewLabels;
}) {
  if (media.type === 'location')
    return (
      <div className="border-border bg-card rounded-lg border p-3 text-sm">
        <div className="bg-muted mb-2 flex h-20 items-center justify-center rounded">
          <MapPin className="text-primary h-7 w-7" />
        </div>
        <p className="font-medium break-words">
          {media.name || labels?.location || 'Location'}
        </p>
        {media.address && (
          <p className="text-muted-foreground text-xs break-words">
            {media.address}
          </p>
        )}
        {Number.isFinite(media.latitude) &&
          Number.isFinite(media.longitude) && (
            <p className="text-muted-foreground text-xs">
              {media.latitude}, {media.longitude}
            </p>
          )}
      </div>
    );
  if (media.type === 'image')
    return media.url ? (
      // eslint-disable-next-line @next/next/no-img-element -- Private storage URLs are served through the authenticated object route.
      <img
        src={media.url}
        alt={labels?.image ?? 'Image attachment'}
        className="max-h-44 w-full rounded-t-lg object-contain"
      />
    ) : (
      <p className="text-muted-foreground p-3 text-xs">
        {labels?.image ?? 'Image attachment'}
      </p>
    );
  if (media.type === 'video')
    return media.url ? (
      <video
        src={media.url}
        controls
        preload="metadata"
        aria-label={labels?.video ?? 'Video attachment'}
        className="max-h-44 w-full rounded-t-lg"
      />
    ) : (
      <p className="text-muted-foreground p-3 text-xs">
        {labels?.video ?? 'Video attachment'}
      </p>
    );
  return (
    <div className="border-border bg-muted/50 flex items-center gap-2 rounded-lg border p-3 text-sm">
      <FileText className="h-5 w-5 shrink-0" />
      <span className="break-all">
        {media.filename || labels?.file || 'File attachment'}
      </span>
    </div>
  );
}

/**
 * The list as the customer sees it after tapping the menu button: a sheet with
 * the button label as its title, each section's title, and every row (title,
 * description and a round choice mark). The builder's phone shows it under the
 * message so the rows change as they are typed.
 */
export function InteractiveListSheet({
  payload,
  rowLabel = 'Row title',
}: {
  payload: InteractiveListPayload;
  /** Shown in place of an untitled row. */
  rowLabel?: string;
}) {
  return (
    <div data-list-sheet className="flex max-h-full min-h-0 flex-col overflow-hidden rounded-t-2xl bg-[#111b21] text-white">
      <div className="flex shrink-0 justify-center pt-1.5" aria-hidden>
        <span className="h-1 w-8 rounded-full bg-white/20" />
      </div>
      <p className="shrink-0 truncate px-3 pt-1.5 pb-1 text-center text-[13px] font-semibold">
        {payload.button_label || 'Menu'}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2 [scrollbar-width:none]">
        {payload.sections.map((section, s) => (
          <div key={s}>
            {section.title && (
              <p className="pt-2 pb-0.5 text-[10px] font-semibold tracking-wide text-[#25d366] uppercase">{section.title}</p>
            )}
            {section.rows.map((row, r) => (
              <div key={r} className="flex items-center gap-2 border-b border-white/8 py-1.5 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <p className={cn('truncate text-[12px]', !row.title && 'text-white/40')}>{row.title || rowLabel}</p>
                  {row.description && <p className="truncate text-[10px] text-white/55">{row.description}</p>}
                </div>
                <span aria-hidden className="size-3.5 shrink-0 rounded-full border-[1.5px] border-white/40" />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

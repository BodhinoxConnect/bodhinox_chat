"use client";
import { authFetch } from "@/lib/auth/client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { CornerDownLeft, Loader2, MessageSquare, Paperclip, Search, Zap } from "lucide-react";
import { useTranslations } from "next-intl";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { PanelIcon } from "./panel-icon";
import type { QuickReply } from "@/types";
import { isUsableQuickReply, quickReplyPreview } from "@/lib/inbox/quick-reply-preview";
import { useAuth } from "@/hooks/use-auth";
import {
  FavouriteToggle,
  useFavouritesFirst,
  useQuickReplyFavourites,
} from "./quick-replies/favourite-toggle";
import { PrivateMark, QuickReplyLine, quickReplyText } from "./quick-replies/reply-details";

interface QuickReplyPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (qr: QuickReply) => void;
  /** A02: shows a reply's files and marks a private one. */
  composerTools?: boolean;
}

/**
 * Lists the account's saved quick replies for insertion into the
 * composer. Text snippets fill the textarea; interactive snippets open
 * the builder pre-filled, a file becomes an attachment (handled by the
 * caller's `onPick`).
 */
export function QuickReplyPicker({
  open,
  onOpenChange,
  onPick,
  composerTools = false,
}: QuickReplyPickerProps) {
  const t = useTranslations("Inbox.composer");
  const [items, setItems] = useState<QuickReply[]>([]);
  const [loading, setLoading] = useState(false);
  // Favourites are per member; starring needs agent+ (the route refuses viewers).
  const { canSendMessages } = useAuth();
  const { favourites, setFavourite } = useQuickReplyFavourites(open);
  const sorted = useFavouritesFirst(items, favourites);
  const [query, setQuery] = useState("");
  const previewOf = (qr: QuickReply) => (composerTools ? quickReplyText(qr) : quickReplyPreview(qr));
  const q = query.trim().toLowerCase();
  const shown = q ? sorted.filter((qr) => `${qr.title} ${previewOf(qr)}`.toLowerCase().includes(q)) : sorted;
  // Spotlight-style: one row is active (↑ ↓ or the pointer moves it) and Enter inserts it.
  const [active, setActive] = useState(0);
  const current = Math.min(active, Math.max(shown.length - 1, 0));
  const list = useRef<HTMLUListElement>(null);
  const move = (by: number) => {
    if (shown.length === 0) return;
    const next = (current + by + shown.length) % shown.length;
    setActive(next);
    list.current?.querySelector(`[data-qr-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
  };
  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    }
  };
  const close = (next: boolean) => {
    if (!next) { setQuery(""); setActive(0); }
    onOpenChange(next);
  };
  const pick = (qr: QuickReply) => {
    setQuery("");
    onPick(qr);
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await authFetch("/api/quick-replies", { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!cancelled && res.ok) {
          setItems(((data.quick_replies as QuickReply[]) ?? []).filter(isUsableQuickReply));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={close}>
      {/* The same shape as the other inbox pickers: one large search, then the list. */}
      <DialogContent
        showCloseButton={false}
        className="top-[12vh] flex max-h-[min(76vh,560px)]! translate-y-0 flex-col gap-0 overflow-hidden! p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">{t("quickReplies")}</DialogTitle>
        <form
          className="border-border/70 flex h-13 shrink-0 items-center gap-2.5 border-b px-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (shown[current]) pick(shown[current]);
          }}
        >
          <Search className="text-muted-foreground size-[18px] shrink-0" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActive(0); }}
            onKeyDown={onSearchKey}
            role="combobox"
            aria-expanded
            aria-controls="quick-reply-list"
            aria-activedescendant={shown[current] ? `quick-reply-${shown[current].id}` : undefined}
            placeholder={t("quickRepliesSearch")}
            aria-label={t("quickRepliesSearch")}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none! [&::-webkit-search-cancel-button]:hidden"
          />
          <kbd className="bg-muted text-muted-foreground hidden shrink-0 rounded-md px-1.5 py-0.5 font-sans text-[11px] font-medium sm:inline">Esc</kbd>
        </form>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {loading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
            </div>
          ) : items.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">{t("quickRepliesEmpty")}</p>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">{t("quickRepliesNoMatch")}</p>
          ) : (
            <ul ref={list} id="quick-reply-list" role="listbox" aria-label={t("quickReplies")} className="flex flex-col">
              {shown.map((qr, index) => {
                const favourite = favourites.has(qr.id);
                const prevFavourite = index > 0 && favourites.has(shown[index - 1].id);
                // Section titles only when some replies are starred: Favourites, then the rest.
                const heading =
                  favourites.size > 0 && (index === 0 || prevFavourite !== favourite)
                    ? favourite
                      ? t("quickRepliesFavourites")
                      : t("quickRepliesAll")
                    : null;
                return (
                  <li key={qr.id} role="presentation">
                    {heading && (
                      <p role="presentation" className={cn("text-muted-foreground px-2.5 pb-1 text-xs font-semibold", index === 0 ? "pt-1" : "pt-3")}>{heading}</p>
                    )}
                    <div
                      data-qr-index={index}
                      data-active={index === current || undefined}
                      onPointerMove={() => index !== current && setActive(index)}
                      className="group data-active:bg-muted flex items-center gap-1 rounded-xl pe-1.5 transition-colors duration-100"
                    >
                      <button
                        type="button"
                        id={`quick-reply-${qr.id}`}
                        role="option"
                        aria-selected={index === current}
                        tabIndex={-1}
                        onClick={() => pick(qr)}
                        className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2.5 py-2 text-start outline-none"
                      >
                        <PanelIcon
                          icon={qr.kind === "interactive" ? Zap : qr.kind === "media" ? Paperclip : MessageSquare}
                          tone={qr.kind === "interactive" ? "violet" : "blue"}
                          className="size-8 rounded-[10px]"
                        />
                        <span className="min-w-0 flex-1">
                          {composerTools ? (
                            <>
                              <span className="flex min-w-0 items-center gap-2">
                                <span dir="auto" className="text-foreground truncate text-[13.5px] leading-5 font-medium">{qr.title}</span>
                                <PrivateMark qr={qr} />
                              </span>
                              <QuickReplyLine qr={qr} className="text-[12px] leading-4" />
                            </>
                          ) : (
                            <>
                              <span className="text-foreground block truncate text-[13.5px] leading-5 font-medium">{qr.title}</span>
                              <span className="text-muted-foreground block truncate text-[12px] leading-4">{quickReplyPreview(qr)}</span>
                            </>
                          )}
                        </span>
                      </button>
                      {/* The active row shows ↵ (Enter inserts it); a starred row keeps its star. */}
                      <CornerDownLeft className="text-muted-foreground hidden size-3.5 shrink-0 group-data-active:block rtl:-scale-x-100" aria-hidden />
                      {canSendMessages && (
                        <FavouriteToggle
                          favourite={favourite}
                          title={qr.title}
                          onToggle={(next) => void setFavourite(qr.id, next)}
                          className={cn("rounded-full", !favourite && "opacity-0 group-hover:opacity-100 group-data-active:opacity-100 focus-visible:opacity-100")}
                        />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {/* Keyboard hints, as in Spotlight. */}
        {shown.length > 0 && (
          <div aria-hidden className="border-border/70 text-muted-foreground hidden h-9 shrink-0 items-center gap-3 border-t px-4 text-[11px] sm:flex">
            <span className="flex items-center gap-1"><kbd className="bg-muted rounded px-1 font-sans font-medium">↑</kbd><kbd className="bg-muted rounded px-1 font-sans font-medium">↓</kbd>{t("quickRepliesMove")}</span>
            <span className="flex items-center gap-1"><kbd className="bg-muted rounded px-1 font-sans font-medium">↵</kbd>{t("quickRepliesInsert")}</span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

"use client";
import { authFetch } from "@/lib/auth/client";

import { useEffect, useState } from "react";
import { Loader2, MessageSquare, Search, Zap } from "lucide-react";
import { useTranslations } from "next-intl";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { PanelIcon } from "./panel-icon";
import type { QuickReply } from "@/types";
import { interactivePayloadPreviewText } from "@/lib/whatsapp/interactive";
import { useAuth } from "@/hooks/use-auth";
import {
  FavouriteToggle,
  useFavouritesFirst,
  useQuickReplyFavourites,
} from "./quick-replies/favourite-toggle";

interface QuickReplyPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (qr: QuickReply) => void;
}

/**
 * Lists the account's saved quick replies for insertion into the
 * composer. Text snippets fill the textarea; interactive snippets open
 * the builder pre-filled (handled by the caller's `onPick`).
 */
export function QuickReplyPicker({
  open,
  onOpenChange,
  onPick,
}: QuickReplyPickerProps) {
  const t = useTranslations("Inbox.composer");
  const [items, setItems] = useState<QuickReply[]>([]);
  const [loading, setLoading] = useState(false);
  // Favourites are per member; starring needs agent+ (the route refuses viewers).
  const { canSendMessages } = useAuth();
  const { favourites, setFavourite } = useQuickReplyFavourites(open);
  const sorted = useFavouritesFirst(items, favourites);
  const [query, setQuery] = useState("");
  const previewOf = (qr: QuickReply) =>
    qr.kind === "interactive" && qr.interactive_payload ? interactivePayloadPreviewText(qr.interactive_payload) : (qr.content_text ?? "");
  const q = query.trim().toLowerCase();
  const shown = q ? sorted.filter((qr) => `${qr.title} ${previewOf(qr)}`.toLowerCase().includes(q)) : sorted;
  const close = (next: boolean) => {
    if (!next) setQuery("");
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
          setItems((data.quick_replies as QuickReply[]) ?? []);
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
        className="top-[12vh] flex max-h-[76vh]! translate-y-0 flex-col gap-0 overflow-hidden! p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">{t("quickReplies")}</DialogTitle>
        <form
          className="border-border flex h-14 shrink-0 items-center gap-3 border-b px-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (shown[0]) pick(shown[0]);
          }}
        >
          <Search className="text-muted-foreground size-5 shrink-0" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("quickRepliesSearch")}
            aria-label={t("quickRepliesSearch")}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none! [&::-webkit-search-cancel-button]:hidden"
          />
          <kbd className="border-border text-muted-foreground hidden shrink-0 rounded-md border px-1.5 py-0.5 font-sans text-[11px] sm:inline">Esc</kbd>
        </form>
        <div className="min-h-0 flex-1 overflow-y-auto p-2 [scrollbar-color:var(--input)_transparent] [scrollbar-width:thin]">
          {loading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
            </div>
          ) : items.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">{t("quickRepliesEmpty")}</p>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">{t("quickRepliesNoMatch")}</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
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
                  <li key={qr.id}>
                    {heading && (
                      <p className="text-muted-foreground px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wide uppercase">{heading}</p>
                    )}
                    <div className="group hover:bg-muted flex items-start gap-1 rounded-xl pr-1.5 transition-colors duration-150">
                      <button
                        type="button"
                        onClick={() => pick(qr)}
                        className="flex min-w-0 flex-1 items-start gap-3 rounded-xl px-3 py-2.5 text-left focus-visible:outline-2"
                      >
                        <PanelIcon
                          icon={qr.kind === "interactive" ? Zap : MessageSquare}
                          tone={qr.kind === "interactive" ? "violet" : "blue"}
                          className="mt-0.5 size-8 rounded-lg"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="text-foreground block truncate text-sm font-medium">{qr.title}</span>
                          <span className="text-muted-foreground line-clamp-2 text-xs break-words">{previewOf(qr)}</span>
                        </span>
                      </button>
                      {canSendMessages && (
                        <FavouriteToggle
                          favourite={favourite}
                          title={qr.title}
                          onToggle={(next) => void setFavourite(qr.id, next)}
                          className={cn("mt-2.5", !favourite && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}
                        />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

"use client";

// The card above the text box for the first link in a WhatsApp text (A02, 241). While it shows, the message asks WhatsApp
// for a preview; removed, the link goes without one.

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useTranslations } from "next-intl";

import { linkify } from "@/components/webchat-frame/linkify";
import { authFetch } from "@/lib/auth/client";
import type { LinkPreview } from "@/lib/inbox/link-preview";

/** Typing has stopped for this long before the page is read. */
const SETTLE_MS = 800;

/** WhatsApp shows a preview of the first link only. */
export function firstLink(text: string): string | null {
  for (const part of linkify(text)) if (part.kind === "link") return part.href;
  return null;
}

/** The preview for the text's first link; null while there is none, it was removed or the text has another link now. */
export function useLinkPreview(text: string, enabled: boolean): { preview: LinkPreview | null; remove: () => void } {
  const [settled, setSettled] = useState("");
  // Stays away also after a note was written in between; forgotten when the text has no link any more (a new message).
  const [removed, setRemoved] = useState<string | null>(null);
  const [found, setFound] = useState<{ url: string; preview: LinkPreview } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      setSettled(text);
      if (!firstLink(text)) setRemoved(null);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [text, enabled]);

  // Read once for each link: typing on around it asks nothing again.
  const settledLink = enabled ? firstLink(settled) : null;
  const url = settledLink === removed ? null : settledLink;
  useEffect(() => {
    if (!url) return;
    let current = true;
    void authFetch("/api/inbox/link-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { preview?: LinkPreview | null } | null) => {
        if (current && body?.preview) setFound({ url, preview: body.preview });
      })
      // No card is the answer to every failure; the message itself is not affected.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [url]);

  const link = enabled ? firstLink(text) : null;
  return {
    preview: found && link !== removed && found.url === link ? found.preview : null,
    remove: () => setRemoved(link),
  };
}

export function LinkPreviewCard({ preview, onRemove }: { preview: LinkPreview; onRemove: () => void }) {
  const t = useTranslations("Inbox.composer");
  return (
    <section aria-label={t("linkPreview")} data-link-preview className="border-border bg-muted/40 mb-2 flex items-center gap-3 rounded-xl border p-2">
      {preview.image && (
        // A data: address made by our server: this browser never contacts the site.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={preview.image} alt="" className="size-14 shrink-0 rounded-lg object-cover" />
      )}
      <div className="min-w-0 flex-1 text-xs">
        {preview.title && <p dir="auto" className="text-foreground truncate text-sm font-medium">{preview.title}</p>}
        {preview.title && preview.description && <p dir="auto" className="text-muted-foreground truncate">{preview.description}</p>}
        <p className="text-muted-foreground truncate"><bdi>{preview.site}</bdi></p>
        <p className="text-muted-foreground mt-0.5">{t("linkPreviewHint")}</p>
      </div>
      <button
        type="button"
        onClick={onRemove}
        aria-label={t("removeLinkPreview")}
        title={t("removeLinkPreview")}
        className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-8 shrink-0 place-items-center self-start rounded-full pointer-coarse:size-11"
      >
        <X className="size-4" aria-hidden />
      </button>
    </section>
  );
}

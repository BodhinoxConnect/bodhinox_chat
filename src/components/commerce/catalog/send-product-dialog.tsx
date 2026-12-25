"use client";

/**
 * "Send products" from the inbox: one product, a list of up to 30 products in
 * sections, the whole catalogue, or (v3.0-h, NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED)
 * a carousel of 2 to 10 products. Products come from the catalogue linked to
 * the conversation's number, which is also the number it sends from. The
 * server refuses a closed 24-hour window, a blocked contact or a number with
 * no catalogue; its message is shown as is.
 */

import { useEffect, useState } from "react";
import { GalleryHorizontal, LayoutList, Loader2, Package, Plus, Send, ShoppingBag, Store, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { PRODUCT_CAROUSEL_LIMITS as C, productCarouselPublicEnabled } from "@/lib/commerce/product-carousel";
import { COMMERCE_NODE_LIMITS as L } from "@/lib/flows/commerce-nodes";
import { cn } from "@/lib/utils";
import { sendProduct, sendRejectedDefinitely, type ProductPublic, type SendProductBody } from "./catalog-api";
import { ProductPicker } from "./product-picker";

export type SendProductKind = "product" | "product_list" | "catalog" | "product_carousel";

export interface DraftSection {
  title: string;
  products: { id: string; name: string }[];
}

/** The request body for the current draft, or null while something required is missing. */
export function draftBody(kind: SendProductKind, draft: {
  header: string; body: string; footer: string; single: string | null; thumbnail: string | null; sections: DraftSection[];
  carousel: { id: string; name: string }[];
}): SendProductBody | null {
  const footer = draft.footer.trim() || undefined;
  if (kind === "product") return draft.single ? { kind, product_id: draft.single, body: draft.body.trim() || undefined, footer } : null;
  if (kind === "catalog") {
    return draft.body.trim() ? { kind, body: draft.body.trim(), footer, thumbnail_product_id: draft.thumbnail ?? undefined } : null;
  }
  if (kind === "product_carousel") {
    if (!draft.body.trim() || draft.carousel.length < C.minCards || draft.carousel.length > C.maxCards) return null;
    return { kind, body: draft.body.trim(), product_ids: draft.carousel.map((p) => p.id) };
  }
  const sections = draft.sections.filter((s) => s.products.length > 0);
  const total = sections.reduce((sum, s) => sum + s.products.length, 0);
  if (!draft.header.trim() || !draft.body.trim() || !sections.length || total > L.maxProducts) return null;
  if (sections.length > 1 && sections.some((s) => !s.title.trim())) return null;
  return {
    kind,
    header: draft.header.trim(),
    body: draft.body.trim(),
    footer,
    sections: sections.map((s) => ({ title: s.title.trim(), product_ids: s.products.map((p) => p.id) })),
  };
}

const blankSection = (): DraftSection => ({ title: "", products: [] });

export function SendProductDialog({ open, onOpenChange, conversationId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string;
}) {
  const t = useTranslations("Commerce.catalog.sendDialog");
  const [kind, setKind] = useState<SendProductKind>("product");
  const [header, setHeader] = useState("");
  const [body, setBody] = useState("");
  const [footer, setFooter] = useState("");
  const [single, setSingle] = useState<string | null>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [sections, setSections] = useState<DraftSection[]>([blankSection()]);
  const [carousel, setCarousel] = useState<{ id: string; name: string }[]>([]);
  const [sending, setSending] = useState(false);
  // One id per send: a double click or a retry after an unknown outcome never
  // sends twice; a definite refusal gets a new one.
  const [requestId, setRequestId] = useState("");

  useEffect(() => {
    if (open) setRequestId(crypto.randomUUID());
  }, [open]);

  const payload = draftBody(kind, { header, body, footer, single, thumbnail, sections, carousel });
  const total = sections.reduce((sum, s) => sum + s.products.length, 0);
  const ready = Boolean(payload && requestId) && !sending;

  const reset = () => {
    setHeader("");
    setBody("");
    setFooter("");
    setSingle(null);
    setThumbnail(null);
    setSections([blankSection()]);
    setCarousel([]);
  };

  const send = async () => {
    if (!payload || !ready) return;
    setSending(true);
    try {
      const res = await sendProduct(conversationId, requestId, payload);
      if (!res.ok) {
        if (sendRejectedDefinitely(res.status, res.code)) setRequestId(crypto.randomUUID());
        toast.error(res.error || t("failed"));
        return;
      }
      toast.success(t("sent"));
      reset();
      onOpenChange(false);
    } catch {
      toast.error(t("failed"));
    } finally {
      setSending(false);
    }
  };

  const toggleInSection = (index: number, product: ProductPublic) => {
    setSections((prev) => prev.map((s, i) => {
      const has = s.products.some((p) => p.id === product.id);
      if (i === index) return { ...s, products: has ? s.products.filter((p) => p.id !== product.id) : [...s.products, { id: product.id, name: product.name }] };
      // A product appears once per message: picking it here moves it from another section.
      return { ...s, products: s.products.filter((p) => p.id !== product.id) };
    }));
  };

  const kinds: { kind: SendProductKind; icon: typeof Package }[] = [
    { kind: "product", icon: Package },
    { kind: "product_list", icon: LayoutList },
    { kind: "catalog", icon: Store },
    ...(productCarouselPublicEnabled() ? [{ kind: "product_carousel" as const, icon: GalleryHorizontal }] : []),
  ];
  // Apple-style: small section labels, inset cards, fields without boxes inside the
  // message card (built the way the customer sees it), pill buttons.
  const label = "text-muted-foreground block px-1 pb-1 text-[13px] font-semibold";
  const bare = "w-full bg-transparent outline-none placeholder:text-muted-foreground/70";
  const setSectionTitle = (index: number, title: string) =>
    setSections((prev) => prev.map((s, i) => (i === index ? { ...s, title } : s)));

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader className="flex-row items-center gap-3 pr-12">
          <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-xl" aria-hidden>
            <ShoppingBag className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <SheetTitle className="text-[15px] font-semibold">{t("title")}</SheetTitle>
            <SheetDescription className="text-[12px] leading-4">{t("description")}</SheetDescription>
          </div>
        </SheetHeader>

        <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-4">
          {/* What to send: a segmented control with an icon on each. */}
          <div role="tablist" aria-label={t("kindLabel")} className={cn("bg-muted grid gap-0.5 rounded-xl p-1", kinds.length === 4 ? "grid-cols-4" : "grid-cols-3")}>
            {kinds.map(({ kind: k, icon: Icon }) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={kind === k}
                onClick={() => setKind(k)}
                className={cn(
                  "inline-flex min-h-8 min-w-0 items-center justify-center gap-1.5 rounded-lg px-1 py-1 text-[13px] leading-4 sm:px-2 font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  kind === k ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Icon className="size-3.5 shrink-0 max-sm:hidden" aria-hidden />
                <span className="min-w-0 break-words">{t(`kinds.${k}`)}</span>
              </button>
            ))}
          </div>

          {kind === "product" && (
            <div>
              <span className={label}>{t("product")}</span>
              <ProductPicker conversationId={conversationId} selected={single ? [single] : []} keyOf={(p) => p.id}
                onToggle={(p) => setSingle((cur) => (cur === p.id ? null : p.id))} />
            </div>
          )}

          {kind === "catalog" && (
            <div>
              <span className={label}>{t("thumbnail")}</span>
              <ProductPicker conversationId={conversationId} selected={thumbnail ? [thumbnail] : []} keyOf={(p) => p.id}
                onToggle={(p) => setThumbnail((cur) => (cur === p.id ? null : p.id))} />
            </div>
          )}

          {kind === "product_list" && (
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-2 px-1">
                <span className="text-muted-foreground text-[13px] font-semibold">{t("sections")}</span>
                <span className={cn("text-[11px] tabular-nums", total >= L.maxProducts ? "text-amber-600" : "text-muted-foreground")}>
                  {total} / {L.maxProducts}
                </span>
              </div>
              {sections.map((section, index) => (
                <div key={index} data-product-section className="bg-muted/60 space-y-2 rounded-2xl p-2">
                  <div className="bg-card ring-border/60 focus-within:ring-primary/35 flex h-9 items-center gap-2 rounded-xl pr-1 pl-3 ring-1">
                    <input aria-label={t("sectionTitle", { max: L.sectionTitle })} value={section.title} maxLength={L.sectionTitle}
                      onChange={(e) => setSectionTitle(index, e.target.value)}
                      placeholder={t("sectionShort", { n: index + 1 })} className={cn(bare, "min-w-0 flex-1 text-[13px] font-medium")} />
                    {sections.length > 1 && (
                      <button type="button" aria-label={t("removeSection")} onClick={() => setSections((prev) => prev.filter((_, i) => i !== index))}
                        className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 grid size-7 shrink-0 place-items-center rounded-lg transition-colors">
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    )}
                  </div>
                  {section.products.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {section.products.map((p) => (
                        <span key={p.id} className="bg-card ring-border/60 inline-flex min-h-6 max-w-full items-center gap-1 rounded-xl pr-0.5 pl-2.5 text-[12px] ring-1">
                          <span className="min-w-0 break-words">{p.name}</span>
                          <button type="button" aria-label={t("removeProduct", { name: p.name })}
                            onClick={() => setSections((prev) => prev.map((s, i) => (i === index ? { ...s, products: s.products.filter((x) => x.id !== p.id) } : s)))}
                            className="text-muted-foreground hover:text-foreground hover:bg-muted grid size-5 shrink-0 place-items-center rounded-full">
                            <X className="size-3" aria-hidden />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <ProductPicker conversationId={conversationId} selected={section.products.map((p) => p.id)} keyOf={(p) => p.id}
                    disabled={total >= L.maxProducts} onToggle={(p) => toggleInSection(index, p)} />
                </div>
              ))}
              {sections.length < L.maxSections && (
                <button type="button" onClick={() => setSections((prev) => [...prev, blankSection()])}
                  className="text-primary hover:bg-primary/10 inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors">
                  <Plus className="size-3.5" aria-hidden />
                  {t("addSection")}
                </button>
              )}
            </div>
          )}

          {kind === "product_carousel" && (
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-2 px-1">
                <span className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">
                  {t("carouselProducts", { min: C.minCards, max: C.maxCards })}
                </span>
                <span className={cn("text-[11px] tabular-nums", carousel.length >= C.maxCards ? "text-amber-600" : "text-muted-foreground")}>
                  {carousel.length} / {C.maxCards}
                </span>
              </div>
              {carousel.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {carousel.map((p) => (
                    <span key={p.id} className="bg-card ring-border/60 inline-flex h-6 max-w-full items-center gap-1 rounded-full pr-0.5 pl-2.5 text-[12px] ring-1">
                      <span className="truncate">{p.name}</span>
                      <button type="button" aria-label={t("removeProduct", { name: p.name })}
                        onClick={() => setCarousel((prev) => prev.filter((x) => x.id !== p.id))}
                        className="text-muted-foreground hover:text-foreground hover:bg-muted grid size-5 place-items-center rounded-full">
                        <X className="size-3" aria-hidden />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <ProductPicker conversationId={conversationId} selected={carousel.map((p) => p.id)} keyOf={(p) => p.id}
                disabled={carousel.length >= C.maxCards}
                onToggle={(p) => setCarousel((prev) => (prev.some((x) => x.id === p.id)
                  ? prev.filter((x) => x.id !== p.id) : [...prev, { id: p.id, name: p.name }]))} />
            </div>
          )}

          {/* The message, as the customer will see it: header (lists), text, footer. */}
          <div>
            <span className={label}>{t("messageLabel")}</span>
            <div className="bg-muted/60 rounded-2xl p-2">
              <div className="bg-card ring-border/60 focus-within:ring-primary/35 space-y-1 rounded-xl px-3 pt-2.5 pb-2 ring-1 transition-shadow">
                {kind === "product_list" && (
                  <input id="send-product-header" aria-label={t("header", { max: L.header })} value={header} maxLength={L.header}
                    onChange={(e) => setHeader(e.target.value)} placeholder={t("headerShort")} className={cn(bare, "text-[14px] font-semibold")} />
                )}
                <textarea id="send-product-body" aria-label={kind === "product" ? t("bodyOptional", { max: L.body }) : t("body", { max: L.body })}
                  value={body} maxLength={L.body} rows={2} onChange={(e) => setBody(e.target.value)}
                  placeholder={kind === "product" ? t("bodyOptionalShort") : t("bodyShort")}
                  className={cn(bare, "field-sizing-content max-h-40 min-h-10 resize-none text-[13px] leading-5")} />
                <div className="flex items-center gap-2">
                  {kind !== "product_carousel" && (
                    <input id="send-product-footer" aria-label={t("footer", { max: L.footer })} value={footer} maxLength={L.footer}
                      onChange={(e) => setFooter(e.target.value)} placeholder={t("footerShort")} className={cn(bare, "text-muted-foreground min-w-0 flex-1 text-[12px]")} />
                  )}
                  <span className={cn("ml-auto shrink-0 text-[11px] tabular-nums", body.length > L.body - 50 ? "text-amber-600" : "text-muted-foreground/70")}>
                    {L.body - body.length}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <SheetFooter className="border-border/70 flex-row items-center gap-3 border-t">
          <p className="text-muted-foreground min-w-0 flex-1 text-[11px] leading-4">{t("windowHelp")}</p>
          <Button className="shrink-0 rounded-full" onClick={() => void send()} disabled={!ready}>
            {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            {t("send")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

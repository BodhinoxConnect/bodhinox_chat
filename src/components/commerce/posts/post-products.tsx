"use client";

/** The products a post names: the picked ones in order, and a search through the shop's live products (the builder's search). */
import { useDeferredValue, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Plus, Search, X } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { PublicProduct } from "@/lib/commerce/public-shop";

export function PostProducts({ value, max, readOnly, onChange }: {
  value: Array<{ id: string; name: string }>; max: number; readOnly: boolean; onChange: (next: Array<{ id: string; name: string }>) => void;
}) {
  const t = useTranslations("Commerce.posts.editor");
  const [query, setQuery] = useState("");
  const words = useDeferredValue(query.trim());
  const [found, setFound] = useState<{ words: string; products: PublicProduct[]; failed?: boolean } | null>(null);
  useEffect(() => {
    if (!words) return;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      authFetch(`/api/commerce/store-site/products?q=${encodeURIComponent(words)}`, { signal: stop.signal })
        .then(async (res) => { if (!res.ok) throw new Error(String(res.status)); setFound({ words, products: ((await res.json()) as { products: PublicProduct[] }).products }); })
        .catch(() => { if (!stop.signal.aborted) setFound({ words, products: [], failed: true }); });
    }, 250);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [words]);
  const offered = found?.words === words ? found.products.filter((p) => !value.some((v) => v.id === p.id)) : null;

  return (
    <div className="space-y-2">
      <Label htmlFor="post-products">{t("products")}</Label>
      {value.length > 0 && (
        <ul className="divide-y divide-separator rounded-lg border border-border">
          {value.map((p) => (
            <li key={p.id} className="flex min-h-11 items-center gap-2 ps-3 pe-1">
              <span className="min-w-0 flex-1 break-words text-sm">{p.name}</span>
              {!readOnly && (
                <Button type="button" size="icon-sm" variant="ghost" className="pointer-coarse:size-11" aria-label={t("removeProduct", { name: p.name })}
                  onClick={() => onChange(value.filter((v) => v.id !== p.id))}><X /></Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {readOnly ? (value.length === 0 && <p id="post-products" className="text-sm text-muted-foreground">{t("noProducts")}</p>)
        : value.length >= max ? <p id="post-products" className="text-xs text-muted-foreground">{t("productsFull", { max })}</p> : (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input id="post-products" type="search" className="ps-8" placeholder={t("searchProducts")} value={query} onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />
            </div>
            {words && (
              <div className="rounded-lg border border-border p-1" aria-live="polite">
                {!offered ? <div className="grid place-items-center p-3"><Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t("searching")} /></div>
                  : offered.length === 0 ? <p className="p-2 text-sm text-muted-foreground">{t(found?.failed ? "productsFailed" : "noProductFound")}</p>
                  : offered.slice(0, 8).map((p) => (
                    <button key={p.id} type="button" onClick={() => { onChange([...value, { id: p.id, name: p.name }]); setQuery(""); }}
                      className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-muted">
                      <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1 break-words">{p.name}</span>
                    </button>
                  ))}
              </div>
            )}
          </>
        )}
    </div>
  );
}

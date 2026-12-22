"use client";

/** The builder's form controls: one look for every field of a section, a module, the theme and the store pages. */
import { useDeferredValue, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Ban, Check, ChevronDown, ImageIcon, Link2, Loader2, Plus, RotateCcw, Search, Smartphone, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import type { PublicProduct } from "@/lib/commerce/public-shop";
import { colorParts, resolveColor, withOpacity } from "@/lib/commerce/shop-color-value";
import { readableOn } from "@/lib/commerce/shop-templates";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { isoToZonedInput, zonedInputToIso } from "@/lib/time/workspace-time";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { allSections, BLOCK_SPLITS, MORE_ROOM, SHOP_PAGE_SLUGS, videoFile, youtubeId, type BlockSplit, type FieldValues, type ShopField, type ShopSection, type TrustIcon } from "@/lib/commerce/shop-sections";
import { inUse, isExtra } from "./builder-blocks";
import { CreateDialog, useDraftName } from "./builder-create";
import { ColorPicker, HexInput, swatchStyle } from "./builder-color-picker";
import { keepUnfinished, unfinishedKey, unfinishedOf, useUnfinished } from "./builder-unfinished";
import { useBuilder, useSectionName } from "./builder-context";
import { TRUST_ICON } from "./builder-icons";
import { freeAnchor } from "./builder-pages";
import { rememberColor } from "./builder-recent-colors";
import { RichInput } from "./builder-rich";
import { DatePicker } from "@/components/ui/date-picker";

/** A setting and its name: above each other, or side by side (`row`) for a small control. */
export function Field({ id, label, hint, row, children }: { id?: string; label: string; hint?: string; row?: boolean; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className={row ? "grid grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)] items-center gap-3" : "space-y-1.5"}>
        <Label htmlFor={id} className={cn("text-[13px]", row ? "font-normal leading-snug" : "font-medium")}>{label}</Label>
        {row ? <div className="min-w-0">{children}</div> : children}
      </div>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A group of fields under a small heading, split from the one above by a hairline. */
export function FieldGroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="space-y-4 border-b border-border px-4 py-4 last:border-b-0">
      {title && <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>}
      {children}
    </section>
  );
}

/** Something that is shown or left out, with its switch at the end of the line. */
export function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void }) {
  const { canEdit } = useBuilder();
  return (
    <label className="flex min-h-9 items-center justify-between gap-3 text-[13px] font-medium pointer-coarse:min-h-11">
      <span className="min-w-0 break-words">{label}{hint && <span className="block text-xs font-normal text-muted-foreground">{hint}</span>}</span>
      <Switch checked={checked} disabled={!canEdit} aria-label={label} onCheckedChange={onChange} />
    </label>
  );
}

/** One part of a list that is put in order: its handle, its name and its switch. `always`: it cannot be left out. */
export function PartRow({ handle, name, hint, always = false, checked, onChange }: { handle: ReactNode; name: string; hint?: string; always?: boolean; checked: boolean; onChange: (on: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  return (
    <div className="group/row flex min-h-9 items-center gap-1 rounded-lg py-1 pr-2 hover:bg-muted pointer-coarse:min-h-11">
      {/* This list is here to be put in order, so its handles are always in view. */}
      {handle ? <span className="shrink-0 [&>button]:w-7 [&>button]:opacity-100 pointer-coarse:[&>button]:w-11">{handle}</span> : <span aria-hidden className="w-1 shrink-0" />}
      <span className="min-w-0 flex-1 break-words text-[13px]">
        <span className="block font-medium">{name}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
      {always ? <span className="shrink-0 text-xs text-muted-foreground">{t("main.always")}</span>
        : <Switch checked={checked} disabled={!canEdit} aria-label={name} onCheckedChange={onChange} />}
    </div>
  );
}

export function LinkInput({ id, value, onChange, label }: { id: string; value: string | null; onChange: (v: string | null) => void; label?: string }) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { view, doc, canEdit } = useBuilder();
  const nameOf = useSectionName();
  const product = value?.startsWith("/p/") ?? false;
  const [choosing, setChoosing] = useState(false);
  // The sections with a link name: the owner's own name tells which one it is, else the link name does.
  const sectionsAt = (path: string, page: string, sections: ShopSection[]) => {
    const seen = new Set<string>();
    return sections.flatMap((s) => {
      const anchor = s.style?.anchor;
      if (!anchor || seen.has(anchor)) return [];
      seen.add(anchor);
      return [{ value: `${path}#${anchor}`, label: `${page}: ${s.name ?? `${nameOf(s)} (${anchor})`}` }];
    });
  };
  const options = [
    { value: "/", label: tp("home") },
    ...sectionsAt("/", tp("home"), doc.sections),
    { value: "/all", label: tp("allProducts") },
    { value: "/cart", label: tp("cart") },
    ...(doc.customPages ?? []).flatMap((p) => [{ value: `/pages/${p.slug}`, label: p.title }, ...sectionsAt(`/pages/${p.slug}`, p.title, p.sections)]),
    ...SHOP_PAGE_SLUGS.map((slug) => ({ value: `/pages/${slug}`, label: tp(`pages.${slug}`) })),
    ...view.preview.tree.map((c) => ({ value: `/c/${c.id}`, label: `${t("categoryPrefix")}: ${c.name}` })),
    ...view.preview.collections.map((c) => ({ value: `/collections/${c.slug}`, label: `${t("collectionPrefix")}: ${c.title}` })),
  ];
  // A section that was removed, or has another link name now, is not an address to correct by hand.
  if (value?.startsWith("/") && value.includes("#") && !options.some((o) => o.value === value)) options.push({ value, label: t("sectionGone", { name: value.split("#")[1] }) });
  const known = value === null || product || options.some((o) => o.value === value);
  return (
    <div className="space-y-1.5">
      <OptionSelect id={id} aria-label={label} value={product || choosing ? "__product" : value === null ? "" : known ? value : "__url"} disabled={!canEdit}
        onValueChange={(v) => { setChoosing(v === "__product"); if (v !== "__product") onChange(v === "" ? null : v === "__url" ? "https://" : v); }}
        options={[{ value: "", label: t("noLink") }, ...options, { value: "__product", label: t("oneProduct") }, { value: "__url", label: t("webAddress") }]} />
      {(product || choosing) && <ProductInput value={product ? value!.slice(3) : null} onChange={(id) => { setChoosing(!id); onChange(id ? `/p/${id}` : null); }} />}
      {!known && !choosing && (
        <Input aria-label={t("webAddress")} inputMode="url" disabled={!canEdit} value={value ?? ""} placeholder="https://"
          onChange={(e) => onChange(e.target.value || null)} />
      )}
    </div>
  );
}

/** A picture: a large tile that opens the media library, or a web address. */
export function ImageInput({ id, value, onChange }: { id: string; value: string | null; onChange: (v: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { image, pickImage, canEdit } = useBuilder();
  const src = image(value);
  const isUrl = !!value && !value.startsWith("media:");
  const [typing, setTyping] = useState(false);
  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-xl border border-border bg-muted/50">
        <button id={id} type="button" disabled={!canEdit} onClick={() => pickImage(onChange)}
          className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-1.5 text-[13px] font-medium text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none">
          {src
            // eslint-disable-next-line @next/next/no-img-element -- preview of the shop's own picture
            ? <img src={src} alt="" className="size-full object-cover" />
            : <><ImageIcon className="size-5" aria-hidden />{t("choosePicture")}</>}
          {src && <span className="sr-only">{t("changePicture")}</span>}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {value && <Button type="button" size="sm" variant="outline" disabled={!canEdit} onClick={() => pickImage(onChange)}>{t("changePicture")}</Button>}
        {!value && !typing && <Button type="button" size="sm" variant="ghost" disabled={!canEdit} onClick={() => setTyping(true)}><Link2 />{t("pictureAddress")}</Button>}
        {value && <Button type="button" size="sm" variant="ghost" disabled={!canEdit} onClick={() => { onChange(null); setTyping(false); }}><Trash2 />{t("removeItem")}</Button>}
      </div>
      {(isUrl || (typing && !value)) && (
        <Input aria-label={t("pictureAddress")} inputMode="url" placeholder="https://" disabled={!canEdit} value={value ?? ""} onChange={(e) => onChange(e.target.value || null)} />
      )}
    </div>
  );
}

/** One product: the picked one, and a search through every live product of the shop. */
export function ProductInput({ id, value, onChange, viewing = false, none, clear }: { id?: string; value: string | null; onChange: (id: string | null) => void; /** Only what is looked at changes, so agents can pick too. */ viewing?: boolean; /** What it says with nothing picked, and what puts the pick away. */ none?: string; clear?: string }) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, canEdit, addProducts } = useBuilder();
  const known = view.preview.products;
  const picked = known.find((p) => p.id === value) ?? null;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const draft = useDraftName(picked ? null : value);
  const words = useDeferredValue(query.trim());
  const [found, setFound] = useState<{ words: string; products: PublicProduct[]; failed?: boolean } | null>(null);
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      authFetch(`/api/commerce/store-site/products?q=${encodeURIComponent(words)}`, { signal: stop.signal })
        .then(async (res) => { if (!res.ok) throw new Error(String(res.status)); setFound({ words, products: ((await res.json()) as { products: PublicProduct[] }).products }); })
        .catch(() => { if (!stop.signal.aborted) setFound({ words, products: [], failed: true }); });
    }, words ? 250 : 0);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [open, words]);
  const name = (p: PublicProduct) => (
    <>
      {p.images[0]
        // eslint-disable-next-line @next/next/no-img-element -- the shop's own picture
        ? <img src={p.images[0]} alt="" className="size-8 shrink-0 rounded-lg object-cover" />
        : <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted"><ImageIcon className="size-4 text-muted-foreground" /></span>}
      <span className="min-w-0 flex-1 truncate">{p.name}</span>
    </>
  );
  return (
    <div className="space-y-2">
      <button id={id} type="button" disabled={!canEdit && !viewing} aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-10 w-full items-center gap-2.5 rounded-lg border border-input px-2.5 py-1 text-left text-sm outline-none transition-colors hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 pointer-coarse:min-h-11">
        {picked ? name(picked) : <span className="min-w-0 flex-1 truncate text-muted-foreground">{draft ? t("create.draftName", { name: draft }) : value ? t("productGone") : none ?? t("noProduct")}</span>}
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && (
        <div className="rounded-xl border border-border p-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input autoFocus type="search" className="pl-8" aria-label={t("searchProducts")} placeholder={t("searchProducts")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="mt-1.5 max-h-60 overflow-y-auto">
            {!found ? <div className="grid place-items-center p-4"><Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t("loadingProducts")} /></div>
              : found.products.length === 0 ? <p className="p-3 text-center text-[13px] text-muted-foreground">{t(found.failed ? "productsFailed" : "noProductFound")}</p>
              : found.products.map((p) => (
                <button key={p.id} type="button" aria-pressed={p.id === value} onClick={() => { addProducts([p]); onChange(p.id); setOpen(false); }}
                  className={cn("flex min-h-11 w-full items-center gap-2.5 rounded-lg px-1.5 text-left text-[13px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", p.id === value && "bg-primary-soft text-primary")}>
                  {name(p)}
                </button>
              ))}
          </div>
          {canEdit && !viewing && <Button type="button" size="sm" variant="ghost" className="mt-1 w-full" onClick={() => setCreating(true)}><Plus />{t("create.product")}</Button>}
          {value && <Button type="button" size="sm" variant="ghost" className="mt-1 w-full" onClick={() => { onChange(null); setOpen(false); }}><Trash2 />{clear ?? t("removeItem")}</Button>}
        </div>
      )}
      {creating && <CreateDialog kind="product" onClose={() => setCreating(false)} onMade={(made) => { onChange(made); setCreating(false); setOpen(false); }} />}
    </div>
  );
}

/** One collection of the shop, or none; admins can make a new one here. */
function CollectionInput({ id, value, onChange }: { id: string; value: string | null; onChange: (id: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, canEdit } = useBuilder();
  const [creating, setCreating] = useState(false);
  return (
    <div className="space-y-1">
      <OptionSelect id={id} value={value ?? ""} onValueChange={(v) => onChange(v || null)} disabled={!canEdit}
        options={[{ value: "", label: t("noCollection") },
          ...view.preview.collections.map((c) => ({ value: c.id, label: c.published ? c.title : `${c.title} (${t("unpublished")})` }))]} />
      {canEdit && <Button type="button" size="sm" variant="ghost" onClick={() => setCreating(true)}><Plus />{t("create.collection")}</Button>}
      {creating && <CreateDialog kind="collection" onClose={() => setCreating(false)} onMade={(made) => { onChange(made); setCreating(false); }} />}
    </div>
  );
}

/** The first size after "automatic": smaller ones are too small to be meant. */
const AUTO_FIRST = 10;

/** A number with a slider and an exact box. `auto`: 0 is "automatic", the lowest stop of the slider and an empty box. With `first`, the smallest size that can be meant (0 too), the number below it is "automatic". */
export function NumberInput({ id, value, min, max, onChange, unit, auto = false, first }: { id: string; value: number; min: number; max: number; onChange: (v: number) => void; unit?: string; auto?: boolean; first?: number }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  // What is typed, until it is a number in range: the "5" of "50" is not taken for a 5.
  const [typed, setTyped] = useState<string | null>(null);
  const lowest = auto ? first ?? AUTO_FIRST : min;
  const none = first === undefined ? 0 : first - 1;
  const empty = auto && (first === undefined ? !value : value < first);
  // Where 0 is a size, only an empty box is "automatic".
  const zeroIsNone = auto && first !== 0;
  const type = (raw: string) => {
    setTyped(raw);
    const n = Math.round(Number(raw));
    if (raw === "" ? auto : zeroIsNone && n === 0) onChange(none);
    else if (raw !== "" && n >= lowest && n <= max) onChange(n);
  };
  const leave = () => {
    const n = Math.round(Number(typed));
    const next = zeroIsNone && n <= 0 ? none : Math.min(max, Math.max(lowest, n));
    if (typed && Number.isFinite(n) && next !== value) onChange(next);
    setTyped(null);
  };
  return (
    <div className="flex items-center gap-2">
      <input type="range" aria-hidden tabIndex={-1} min={auto ? lowest - 1 : min} max={max} value={empty ? lowest - 1 : value} disabled={!canEdit}
        onChange={(e) => { const n = Number(e.target.value); onChange(auto && n < lowest ? none : n); }} className="h-5 min-w-0 flex-1 cursor-pointer accent-primary disabled:cursor-default" />
      <div className={cn("relative shrink-0", auto ? "w-24" : "w-20")}>
        <Input id={id} type="number" min={lowest} max={max} value={typed ?? (empty ? "" : value)} placeholder={auto ? t("automatic") : undefined} disabled={!canEdit}
          onChange={(e) => type(e.target.value)} onBlur={leave} className={cn("placeholder:text-xs", unit && !empty && "pr-7")} />
        {unit && !empty && <span className="pointer-events-none absolute inset-y-0 right-2.5 grid place-items-center text-xs text-muted-foreground">{unit}</span>}
      </div>
    </div>
  );
}

/** How long some words are drawn, in Latin letters: a Korean one takes the room of two. */
const lengthOf = (words: string): number => [...words].reduce((n, letter) => n + (letter > "\u10ff" ? 2 : 1), 0);

/** One of a few options beside its name: buttons side by side when they fit, else a menu. Options with many words get a line of their own. */
export function ChoiceField<T extends string>(props: { id?: string; label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return <Field id={props.id} row={props.options.every((o) => lengthOf(o.label) <= 15)} label={props.label}><ChoiceInput {...props} /></Field>;
}

function ChoiceInput<T extends string>({ id, label, value, options, onChange }: {
  id?: string; label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  const { canEdit } = useBuilder();
  const short = options.length <= 3 && options.reduce((n, o) => n + lengthOf(o.label), 0) <= 15;
  if (short) return (
    <SegmentedControl size="sm" aria-label={label} value={value} onValueChange={onChange} className="w-full [&>[role=radiogroup]]:w-full [&_[role=radio]]:flex-1 [&_[role=radio]]:px-1.5"
      options={options.map((o) => ({ ...o, disabled: !canEdit }))} />
  );
  return <OptionSelect id={id} aria-label={label} value={value} disabled={!canEdit} onValueChange={(v) => onChange(v as T)} options={options} />;
}

/** A color that is always there and always a plain one: those of the shop's palette. */
export function ColorInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return <ColorRow plain label={label} value={value} onChange={(v) => { if (v) onChange(v); }} />;
}

/**
 * A swatch, its name, and the exact color or the color of the palette it follows. `auto`: the color may be left to the shop (null).
 * `plain`: it can neither follow the palette nor be see-through.
 */
export function ColorRow({ label, value, auto = false, plain = false, onChange }: { label: string; value: string | null; auto?: boolean; plain?: boolean; onChange: (v: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const names = useTranslations("Commerce.storeSite");
  const { canEdit, theme } = useBuilder();
  const id = useId();
  const { key, opacity } = colorParts(value ?? "");
  const follows = key && `${t("paletteColor", { name: names(`colors.${key}`) })}${opacity < 100 ? `, ${opacity}%` : ""}`;
  // A color counts as used when its picker closes or its field is left, not at every step on the way there.
  const before = useRef(value);
  const start = () => { before.current = value; };
  const end = () => { if (value && value !== before.current) rememberColor(value); };
  return (
    <div className={cn("flex items-center", auto ? "gap-2.5" : "gap-3")}>
      <Popover onOpenChange={(open) => (open ? start() : end())}>
        <PopoverTrigger id={`${id}-swatch`} disabled={!canEdit} aria-label={`${t("pickColor", { name: label })}${follows ? `. ${follows}` : ""}`} style={value ? swatchStyle(resolveColor(value, theme.colors)) : undefined}
          className={cn("size-9 shrink-0 rounded-full border border-border shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-coarse:size-11",
            // No color of its own: an empty swatch with a line through it.
            !value && "bg-[linear-gradient(to_top_right,transparent_48%,var(--border)_48%,var(--border)_52%,transparent_52%)]")} />
        {/* It moves over its swatch rather than out of the window; only a window lower than the picker makes it scroll. */}
        <PopoverContent aria-label={t("pickColor", { name: label })} align="start" collisionAvoidance={{ side: "shift", align: "shift" }} className="max-h-(--available-height) w-auto overflow-y-auto p-3">
          <ColorPicker value={value} plain={plain} onChange={onChange} />
          <OwnSwatches value={value} plain={plain} onChange={onChange} />
        </PopoverContent>
      </Popover>
      <div className="min-w-0 flex-1 text-[13px]">
        <label htmlFor={follows ? `${id}-swatch` : id} className={cn("block", auto ? "leading-snug" : "font-medium")}>{label}</label>
        {follows && <span className="block break-words text-xs text-muted-foreground">{follows}</span>}
      </div>
      {!follows && <HexInput id={id} value={value ?? ""} plain={plain} auto={auto} className="w-24" onChange={onChange} onStart={start} onEnd={end} />}
      {auto && value && canEdit && (
        <Button type="button" size="icon-sm" variant="ghost" className="-ml-1 shrink-0" aria-label={t("backToAuto", { name: label })} title={t("backToAuto", { name: label })} onClick={() => onChange(null)}><RotateCcw /></Button>
      )}
    </div>
  );
}

/** The owner's own colors under the picker. Picking one takes its value, as see-through as the one before it. */
function OwnSwatches({ value, plain, onChange }: { value: string | null; plain: boolean; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc } = useBuilder();
  const list = doc.theme.ownColors ?? [];
  if (!list.length) return null;
  const { base, opacity } = colorParts(value ?? "#000000");
  return (
    <div className="mt-3 w-[216px] space-y-1.5 pointer-coarse:w-[236px]">
      <p aria-hidden className="text-xs text-muted-foreground">{t("myColors.title")}</p>
      <div role="group" aria-label={t("myColors.title")} className="flex flex-wrap gap-2 pointer-coarse:gap-1">
        {list.map((own, i) => {
          const name = own.name.trim() || t("myColors.name", { n: i + 1 });
          const on = !!value && base === own.color;
          return (
            <button key={i} type="button" aria-label={name} title={name} aria-pressed={on} onClick={() => onChange(plain ? own.color : withOpacity(own.color, opacity))}
              style={{ ...swatchStyle(own.color), color: readableOn(own.color) }}
              className="grid size-7 place-items-center rounded-full border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover pointer-coarse:size-11">
              {on && <Check className="size-4" aria-hidden />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The name links can lead to a section by. Any words will do; leaving the field makes an address of them that no other section of the page has. */
function AnchorInput({ id, value, onChange }: { id: string; value: string | null; onChange: (v: string | null) => void }) {
  const { doc, selection, canEdit } = useBuilder();
  const [typed, setTyped] = useState<string | null>(null);
  const keep = () => {
    if (typed === null) return;
    const next = typed.trim() ? freeAnchor(doc, selection?.kind === "section" ? selection.id : "", typed) : null;
    if (next !== value) onChange(next);
    setTyped(null);
  };
  return (
    <Input id={id} maxLength={60} disabled={!canEdit} autoCapitalize="none" spellCheck={false} value={typed ?? value ?? ""} onChange={(e) => setTyped(e.target.value)} onBlur={keep}
      // Saving with the keyboard does not leave the field.
      onKeyDown={(e) => { if (!e.nativeEvent.isComposing && (e.key === "Enter" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s"))) keep(); }} />
  );
}

/** Whether the builder's own browser can play a video file: null until it knows. Only its start is asked for, and nothing waits for the answer. */
function usePlays(src: string | null): boolean | null {
  const [known, setKnown] = useState<{ src: string; plays: boolean } | null>(null);
  useEffect(() => {
    if (!src) return;
    const video = document.createElement("video");
    // A file with sound alone has no picture to show.
    video.onloadedmetadata = () => setKnown({ src, plays: video.videoWidth > 0 });
    video.onerror = () => setKnown({ src, plays: false });
    const timer = window.setTimeout(() => { video.preload = "metadata"; video.muted = true; video.src = src; }, 600);
    return () => { window.clearTimeout(timer); video.onloadedmetadata = null; video.onerror = null; video.removeAttribute("src"); video.load(); };
  }, [src]);
  return known && known.src === src ? known.plays : null;
}

/** The section whose settings are open. */
function useOpenSection() {
  const { doc, selection } = useBuilder();
  return selection?.kind === "section" ? allSections(doc).find((s) => s.id === selection.id) : undefined;
}

/** The address of a video file behind a section. What is typed is only taken over once it is one the shop can use; until then it waits (builder-unfinished.ts). */
function FileInput({ id, label, value, onChange }: { id: string; label: string; value: string | null; onChange: (v: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const section = useOpenSection();
  useUnfinished();
  const key = section ? unfinishedKey(section, "backVideo") : id, waiting = unfinishedOf(key, value);
  const [typed, setTyped] = useState<string | null>(null);
  const dead = usePlays(waiting === null ? value : null) === false;
  const type = (text: string) => {
    const next = videoFile(text), wrong = !!text.trim() && !next;
    keepUnfinished(key, wrong ? text : null, value);
    setTyped(wrong ? null : text);
    if (!wrong) onChange(next);
  };
  return (
    <Field id={id} label={label} hint={waiting === null ? t("backVideoHint") : undefined}>
      <Input id={id} inputMode="url" disabled={!canEdit} placeholder="https://" value={waiting ?? typed ?? value ?? ""} aria-invalid={waiting !== null || undefined} aria-describedby={waiting !== null || dead ? `${id}-note` : undefined}
        onChange={(e) => type(e.target.value)} onBlur={() => setTyped(null)} />
      {(waiting !== null || dead) && <p id={`${id}-note`} role="status" className="text-xs text-destructive">{t(waiting !== null ? "backVideoWrong" : "backVideoDead")}</p>}
    </Field>
  );
}

const PERCENT = new Set(["overlay", "x", "y", "width", "focusX", "focusY"]);
const PIXELS = new Set(["between", "minTall", "px", "phonePx", "iconPx", "tall", "thick", "above", "pad", "border", "top", "bottom", "roomLeft", "roomRight", "phoneTall", ...MORE_ROOM]);
const unitOf = (key: string): string | undefined => (PERCENT.has(key) ? "%" : PIXELS.has(key) ? "px" : key === "angle" ? "°" : undefined);

/** The control for one declared field (shop-sections.ts) of a section, an item in it, or a module. */
export function SpecField({ field, values, onChange, idPrefix, name, hint }: {
  field: ShopField; values: FieldValues; onChange: (next: FieldValues, key: string) => void; idPrefix: string; /** The words of another field, when its own do not fit here. */ name?: string; /** For a text or a number. */ hint?: string;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, canEdit } = useBuilder();
  const { timeZone, zoneShort } = useWorkspaceTime();
  const id = `${idPrefix}-${field.key}`;
  const value = values[field.key] ?? null;
  const set = (v: string | number | null) => onChange({ ...values, [field.key]: v }, id);
  const label = t(`fields.${name ?? field.key}` as never);
  switch (field.kind) {
    case "line": return (
      <Field id={id} label={label} hint={hint}><Input id={id} disabled={!canEdit} maxLength={field.max} value={(value as string) ?? ""} onChange={(e) => set(e.target.value || null)} /></Field>
    );
    case "text": return field.rich ? (
      <Field id={id} label={label} hint={hint}><RichInput id={id} label={label} max={field.max} value={value as string | null} onChange={set} /></Field>
    ) : (
      <Field id={id} label={label} hint={field.key === "points" ? t(values.kind === "pay" ? "payHint" : "pointsHint") : hint}><Textarea id={id} disabled={!canEdit} maxLength={field.max} rows={4} value={(value as string) ?? ""} onChange={(e) => set(e.target.value || null)} /></Field>
    );
    case "image": return <Field id={id} label={label}><ImageInput id={id} value={value as string | null} onChange={set} /></Field>;
    case "link": return <Field id={id} label={label}><LinkInput id={id} value={value as string | null} onChange={set} /></Field>;
    case "video": return field.file ? <FileInput id={id} label={label} value={value as string | null} onChange={set} /> : (
      <Field id={id} label={label} hint={t("videoHint")}>
        <Input id={id} inputMode="url" disabled={!canEdit} placeholder="https://youtu.be/" value={(value as string) ?? ""} onChange={(e) => set(e.target.value || null)} />
      </Field>
    );
    case "category": return (
      <Field id={id} label={label}>
        <OptionSelect id={id} value={(value as string) ?? ""} onValueChange={(v) => set(v || null)} disabled={!canEdit}
          options={[{ value: "", label: t("allCategories") }, ...view.preview.tree.map((c) => ({ value: c.id, label: c.name }))]} />
      </Field>
    );
    case "collection": return (
      <Field id={id} label={label} hint={"category" in values ? t("collectionHint") : undefined}>
        <CollectionInput id={id} value={value as string | null} onChange={set} />
      </Field>
    );
    case "form": return (
      <Field id={id} label={label} hint={t("formHint")}>
        <OptionSelect id={id} value={(value as string) ?? ""} onValueChange={(v) => set(v || null)} disabled={!canEdit}
          options={[{ value: "", label: t("noForm") }, ...Object.entries(view.preview.forms ?? {}).map(([value, form]) => ({ value, label: form.name }))]} />
      </Field>
    );
    case "product": return (
      <Field id={id} label={label}>
        <ProductInput id={id} value={value as string | null} onChange={set} />
      </Field>
    );
    case "choice": {
      // On a line that goes up and down one word stands over it and one under it: they are shown or not.
      if (field.key === "labelsAt" && values.slideWay === "updown") return (
        <ChoiceField id={id} label={label} value={value === "none" ? "none" : field.options[0]} onChange={set}
          options={[{ value: field.options[0], label: t("choices.labelsAt.shown") }, { value: "none", label: t("choices.labelsAt.none") }]} />
      );
      if (field.key === "split") return <SplitInput label={label} value={(value as BlockSplit) ?? "one"} onChange={set} />;
      if (field.key === "icon" || field.key === "foldIcon") return <IconInput label={label} value={(value as TrustIcon | "none") ?? field.options[0]} options={field.options as readonly (TrustIcon | "none")[]} onChange={set} />;
      return (
        <ChoiceField id={id} label={label} value={(value as string) ?? field.options[0]} onChange={set}
          options={field.options.map((o) => ({ value: o, label: t(`choices.${field.key}.${o}` as never) }))} />
      );
    }
    case "datetime": return (
      <Field id={id} label={`${label} (${zoneShort})`} hint={field.key === "endsAt" ? t("endsAtHint") : hint}>
        <DatePicker id={id} time label={label} value={isoToZonedInput(value as string | null, timeZone)} onChange={(v) => {
            // A time that does not exist in the zone (a DST gap) keeps the previous value.
            const next = zonedInputToIso(v, timeZone);
            if (next !== undefined) set(next);
          }} disabled={!canEdit} variant="field" />
      </Field>
    );
    case "number": return (
      <Field id={id} row label={label} hint={hint}>
        <NumberInput id={id} value={(value as number) ?? field.default} min={field.min} max={field.max} auto={field.auto} onChange={set} unit={unitOf(field.key)} />
      </Field>
    );
    case "color": return <ColorRow auto={!field.plain} plain={field.plain} label={label} value={value as string | null} onChange={set} />;
    case "anchor": return <Field id={id} label={label} hint={t("anchorHint")}><AnchorInput id={id} value={value as string | null} onChange={set} /></Field>;
  }
}

/**
 * The control of a setting while the phone is looked at: it shows what a phone shows, and what is picked is kept for phones alone (`own`). The sign says so, and
 * the arrow goes back to the computer's value.
 */
export function PhoneField({ field, own, usual, values, onChange, idPrefix, name, hint }: {
  field: ShopField; own: ShopField; /** What a phone shows without a value of its own. */ usual: string | number | null | undefined; values: FieldValues; onChange: (next: FieldValues, key: string) => void; idPrefix: string; name?: string; hint?: string;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const id = `${idPrefix}-${own.key}`, label = t(`fields.${name ?? field.key}` as never), set = inUse([own], values);
  const change = (v: string | number | null) => onChange({ ...values, [own.key]: v }, id);
  const value = set ? values[own.key] : usual;
  // Letters in pixels can be left to the shop, so theirs starts at "automatic".
  const auto = own.kind === "number" && own.key === "phonePx";
  return (
    <div className="flex items-start gap-2">
      <span role="img" aria-label={t("phoneLook.sign")} title={t("phoneLook.sign")} className="grid h-8 shrink-0 place-items-center text-primary"><Smartphone className="size-3.5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        {field.kind === "number" ? (
          <Field id={id} row label={label} hint={hint}><NumberInput id={id} value={(value as number | null | undefined) ?? field.default} min={field.min} max={own.kind === "number" ? own.max : field.max} auto={auto} onChange={change} unit={unitOf(field.key)} /></Field>
        ) : field.kind === "choice" && (
          <ChoiceField id={id} label={label} value={(value as string | null | undefined) ?? field.options[0]} onChange={change} options={field.options.map((o) => ({ value: o, label: t(`choices.${field.key}.${o}` as never) }))} />
        )}
      </div>
      {set && canEdit && <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" aria-label={t("phoneLook.back", { name: label })} title={t("phoneLook.back", { name: label })} onClick={() => change(null)}><RotateCcw /></Button>}
    </div>
  );
}

/** The column layouts most shops use; the others are behind "More options". */
const FIRST_SPLITS = 6;

/** The columns of a blank section, as small drawings. */
function SplitInput({ label, value, onChange }: { label: string; value: BlockSplit; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const splits = Object.keys(BLOCK_SPLITS) as BlockSplit[];
  const draw = (list: BlockSplit[]) => (
      <div role="group" aria-label={label} className="grid grid-cols-3 gap-1.5">
        {list.map((split) => (
          <button key={split} type="button" disabled={!canEdit} aria-pressed={value === split} aria-label={t(`choices.split.${split}`)} title={t(`choices.split.${split}`)} onClick={() => onChange(split)}
            className={cn("flex h-10 gap-1 rounded-lg border p-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11", value === split ? "border-primary ring-1 ring-primary" : "border-border hover:bg-muted")}>
            {BLOCK_SPLITS[split].map((share, i) => <span key={i} aria-hidden style={{ flexGrow: share }} className={cn("basis-0 rounded-sm", value === split ? "bg-primary/50" : "bg-muted-foreground/30")} />)}
          </button>
        ))}
      </div>
  );
  return (
    <Field label={label}>
      {draw(splits.slice(0, FIRST_SPLITS))}
      <MoreOptions label={t("moreColumns")} inUse={splits.indexOf(value) >= FIRST_SPLITS}>{draw(splits.slice(FIRST_SPLITS))}</MoreOptions>
    </Field>
  );
}

/** Settings most people never need stay behind one button, so the first ones are easy to find. `inUse`: one of them is set, so they start open. */
export function MoreOptions({ label, inUse = false, children }: { label?: string; inUse?: boolean; children: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const [open, setOpen] = useState(inUse);
  return (
    <>
      <Button type="button" size="sm" variant="ghost" className="-ml-2" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDown className={cn("transition-transform", open && "rotate-180")} />{label ?? t("moreOptions")}
      </Button>
      {open && children}
    </>
  );
}

/** The finer settings of a blank section and its blocks. */
const TUCKED = new Set(["gap", "valign", "box", "phone", "height", "focusX", "focusY", "buttonSize", "buttonWide", "buttonIcon", "buttonPhone"]);
/** Fields that say how a picture is cut or drawn. */
const OF_PICTURE = new Set(["alt", "phoneImage", "focus", "focusX", "focusY", "fit"]);
/** The layer over the picture behind the blocks of a blank section or a group. */
const SHADE = new Set(["overlay", "shadeColor", "shadeLook"]);

/** Whether a field does something now: not before there is a picture, or while another choice leaves it out. */
export function matters(field: ShopField, values: FieldValues): boolean {
  if (OF_PICTURE.has(field.key) && !values.image) return false;
  // A collection has an order of its own.
  if (field.key === "sort" && values.collection) return false;
  switch (field.key) {
    // A picture in its own shape is not cut.
    case "fit": return values.kind !== "image" || (values.shape ?? "auto") !== "auto";
    // A picture of the shop's own stands in the icon's place.
    case "icon": return !values.image;
    case "beforeWords": case "afterWords": return values.labelsAt !== "none";
    case "dotInk": return !!values.dotColor;
    case "arrowsAt": return values.view === "slider";
    // Cards in a slider are one row.
    case "rowGap": return values.view !== "slider";
    case "onPhones": return values.view !== "slider" && values.view !== "phoneSlider";
    case "phoneTall": return values.look === "space";
    // Thin ends look the same.
    case "ends": return values.look !== "space" && ((values.thick as number | null | undefined) ?? 1) > 2;
    case "cover": case "videoWords": return !!values.video;
    case "videoFit": case "loops": return !!values.video && !youtubeId(values.video as string);
    // A height of its own comes before the shape.
    case "shape": return (values.pictureTall ?? "auto") === "auto";
    case "focusX": case "focusY": return (values.shape ?? "auto") !== "auto";
    // One large review is one.
    case "reviewCount": return values.reviewLook !== "large";
    case "seconds": return values.play === "on";
    case "videoPhone": return !!values.backVideo;
    // An outline button has an edge without one set here.
    case "borderColor": return !!values.border || values.tone === "outline";
    // A group as wide as its place has no side to be on.
    case "align": case "phoneAlign": return values.kind !== "group" || !!values.align || ((values.width as number | null | undefined) ?? 100) < 100 || (!!values.phoneWidth && (values.phoneWidth as number) < 100);
    case "tall": return values.look === "space";
    case "thick": return values.look !== "space";
    case "width": case "textColor": return !(values.kind === "line" && values.look === "space");
    default: return true;
  }
}

/** Every control of a section or block. Fields added later, and with `tucked` the finer ones, are behind "More options". */
export function SpecFields({ fields, values, onChange, idPrefix, tucked = false, names }: {
  fields: ShopField[]; values: FieldValues; onChange: (next: FieldValues, key: string) => void; idPrefix: string; tucked?: boolean; /** Fields with the words of another one. */ names?: Record<string, string>;
}) {
  const shown = fields.filter((f) => matters(f, values) && (values.image || values.backVideo || !(tucked && SHADE.has(f.key))));
  // The picture of a blank section lies behind its blocks; that of a block is the block itself.
  const behind = tucked && fields.some((f) => f.key === "split");
  const draw = (list: ShopField[]) => list.map((f) => <SpecField key={f.key} field={f} values={values} idPrefix={idPrefix} onChange={onChange} name={behind && f.key === "image" ? "background" : names?.[f.key]} />);
  const section = useOpenSection();
  const waits = !!section && fields.some((f) => f.key === "backVideo") && unfinishedOf(unfinishedKey(section, "backVideo"), (values.backVideo as string | null | undefined) ?? null) !== null;
  // A section whose settings are all rare ones shows its first one, not only a closed "More options".
  const onlyRare = !tucked && shown.every(isExtra);
  const finer = shown.filter((f, i) => (isExtra(f) && !(onlyRare && i === 0)) || (tucked && (TUCKED.has(f.key) || (behind && (f.key === "image" || f.key === "overlay")))));
  return <>{draw(shown.filter((f) => !finer.includes(f)))}{finer.length > 0 && <MoreOptions inUse={inUse(finer, values) || waits}>{draw(finer)}</MoreOptions>}</>;
}

function IconInput({ label, value, options, onChange }: { label: string; value: TrustIcon | "none"; options: readonly (TrustIcon | "none")[]; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  return (
    <Field label={label}>
      <div role="group" aria-label={label} className={cn("grid gap-1", options.length > 8 ? "grid-cols-9" : "grid-cols-8")}>
        {options.map((option) => {
          const Icon = option === "none" ? Ban : TRUST_ICON[option], name = t(`choices.foldIcon.${option}`);
          const on = value === option;
          return (
            <button key={option} type="button" disabled={!canEdit} aria-pressed={on} aria-label={name} title={name}
              onClick={() => onChange(option)}
              className={cn("grid aspect-square place-items-center rounded-lg border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
                on ? "border-primary bg-primary-soft text-primary" : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground")}>
              <Icon className="size-4" aria-hidden />
            </button>
          );
        })}
      </div>
    </Field>
  );
}

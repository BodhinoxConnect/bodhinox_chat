"use client";

/** The builder's form controls: one look for every field of a section, a module, the theme and the store pages. */
import { useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { HexColorPicker } from "react-colorful";
import { ImageIcon, Link2, Trash2 } from "lucide-react";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { isoToZonedInput, zonedInputToIso } from "@/lib/time/workspace-time";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { SHOP_PAGE_SLUGS, type FieldValues, type ShopField, type TrustIcon } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { TRUST_ICON } from "./builder-icons";

export function Field({ id, label, hint, children }: { id?: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-[13px] font-medium">{label}</Label>
      {children}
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

export function LinkInput({ id, value, onChange, label }: { id: string; value: string | null; onChange: (v: string | null) => void; label?: string }) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { view, canEdit } = useBuilder();
  const options = [
    { value: "/", label: tp("home") },
    { value: "/all", label: tp("allProducts") },
    { value: "/cart", label: tp("cart") },
    ...SHOP_PAGE_SLUGS.map((slug) => ({ value: `/pages/${slug}`, label: tp(`pages.${slug}`) })),
    ...view.preview.tree.map((c) => ({ value: `/c/${c.id}`, label: `${t("categoryPrefix")}: ${c.name}` })),
    ...view.preview.collections.map((c) => ({ value: `/collections/${c.slug}`, label: `${t("collectionPrefix")}: ${c.title}` })),
    ...view.preview.products.map((p) => ({ value: `/p/${p.id}`, label: `${t("productPrefix")}: ${p.name}` })),
  ];
  const known = value === null || options.some((o) => o.value === value);
  return (
    <div className="space-y-1.5">
      <OptionSelect id={id} aria-label={label} value={value === null ? "" : known ? value : "__url"} disabled={!canEdit}
        onValueChange={(v) => onChange(v === "" ? null : v === "__url" ? "https://" : v)}
        options={[{ value: "", label: t("noLink") }, ...options, { value: "__url", label: t("webAddress") }]} />
      {!known && (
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

/** A number with a slider and an exact box. */
export function NumberInput({ id, value, min, max, onChange, unit }: { id: string; value: number; min: number; max: number; onChange: (v: number) => void; unit?: string }) {
  const { canEdit } = useBuilder();
  const set = (raw: string) => { const n = Math.round(Number(raw)); if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n))); };
  return (
    <div className="flex items-center gap-3">
      <input type="range" aria-hidden tabIndex={-1} min={min} max={max} value={value} disabled={!canEdit} onChange={(e) => set(e.target.value)}
        className="h-5 min-w-0 flex-1 cursor-pointer accent-primary disabled:cursor-default" />
      <div className="relative w-20 shrink-0">
        <Input id={id} type="number" min={min} max={max} value={value} disabled={!canEdit} onChange={(e) => set(e.target.value)} className={unit ? "pr-7" : undefined} />
        {unit && <span className="pointer-events-none absolute inset-y-0 right-2.5 grid place-items-center text-xs text-muted-foreground">{unit}</span>}
      </div>
    </div>
  );
}

/** One of a few options: buttons side by side when they fit, else a menu. */
export function ChoiceInput<T extends string>({ id, label, value, options, onChange }: {
  id?: string; label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  const { canEdit } = useBuilder();
  const short = options.length <= 3 && options.reduce((n, o) => n + o.label.length, 0) <= 26;
  if (short) return (
    <SegmentedControl size="sm" aria-label={label} value={value} onValueChange={onChange} className="w-full [&>[role=radiogroup]]:w-full [&_[role=radio]]:flex-1"
      options={options.map((o) => ({ ...o, disabled: !canEdit }))} />
  );
  return <OptionSelect id={id} aria-label={label} value={value} disabled={!canEdit} onValueChange={(v) => onChange(v as T)} options={options} />;
}

export function ColorInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, theme } = useBuilder();
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const inUse = [...new Set(Object.values(theme.colors))];
  return (
    <div className="flex items-center gap-3">
      <Popover>
        <PopoverTrigger disabled={!canEdit} aria-label={t("pickColor", { name: label })} style={{ background: value }}
          className="size-9 shrink-0 rounded-full border border-border shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-coarse:size-11" />
        <PopoverContent align="start" className="w-auto space-y-3 p-3">
          <HexColorPicker color={value} onChange={onChange} style={{ width: 216, height: 176 }} />
          <div className="flex gap-2" role="group" aria-label={t("shopColors")}>
            {inUse.map((c) => (
              <button key={c} type="button" aria-label={c} aria-pressed={c === value} onClick={() => onChange(c)} style={{ background: c }}
                className="size-7 rounded-full border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-coarse:size-9" />
            ))}
          </div>
        </PopoverContent>
      </Popover>
      <label htmlFor={id} className="min-w-0 flex-1 text-[13px] font-medium">{label}</label>
      <Input id={id} className="w-24 font-mono text-xs uppercase" maxLength={7} disabled={!canEdit} value={text ?? value} onBlur={() => setText(null)}
        onChange={(e) => { const next = e.target.value.trim().toLowerCase(); setText(next); if (/^#[0-9a-f]{6}$/.test(next)) onChange(next); }} />
    </div>
  );
}

/** The control for one declared field (shop-sections.ts) of a section, an item in it, or a module. */
export function SpecField({ field, values, onChange, idPrefix }: {
  field: ShopField; values: FieldValues; onChange: (next: FieldValues, key: string) => void; idPrefix: string;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, canEdit } = useBuilder();
  const { timeZone, zoneShort } = useWorkspaceTime();
  const id = `${idPrefix}-${field.key}`;
  const value = values[field.key] ?? null;
  const set = (v: string | number | null) => onChange({ ...values, [field.key]: v }, id);
  const label = t(`fields.${field.key}` as never);
  switch (field.kind) {
    case "line": return (
      <Field id={id} label={label}><Input id={id} disabled={!canEdit} maxLength={field.max} value={(value as string) ?? ""} onChange={(e) => set(e.target.value || null)} /></Field>
    );
    case "text": return (
      <Field id={id} label={label}><Textarea id={id} disabled={!canEdit} maxLength={field.max} rows={4} value={(value as string) ?? ""} onChange={(e) => set(e.target.value || null)} /></Field>
    );
    case "image": return <Field id={id} label={label}><ImageInput id={id} value={value as string | null} onChange={set} /></Field>;
    case "link": return <Field id={id} label={label}><LinkInput id={id} value={value as string | null} onChange={set} /></Field>;
    case "video": return (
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
        <OptionSelect id={id} value={(value as string) ?? ""} onValueChange={(v) => set(v || null)} disabled={!canEdit}
          options={[{ value: "", label: t("noCollection") },
            ...view.preview.collections.map((c) => ({ value: c.id, label: c.published ? c.title : `${c.title} (${t("unpublished")})` }))]} />
      </Field>
    );
    case "product": return (
      <Field id={id} label={label}>
        <OptionSelect id={id} value={(value as string) ?? ""} onValueChange={(v) => set(v || null)} disabled={!canEdit}
          options={[{ value: "", label: t("noProduct") }, ...view.preview.products.map((p) => ({ value: p.id, label: p.name }))]} />
      </Field>
    );
    case "choice":
      if (field.key === "icon") return <IconInput label={label} value={value as TrustIcon} options={field.options as readonly TrustIcon[]} onChange={set} />;
      return (
        <Field id={id} label={label}>
          <ChoiceInput id={id} label={label} value={(value as string) ?? field.options[0]} onChange={set}
            options={field.options.map((o) => ({ value: o, label: t(`choices.${field.key}.${o}` as never) }))} />
        </Field>
      );
    case "datetime": return (
      <Field id={id} label={`${label} (${zoneShort})`} hint={t("endsAtHint")}>
        <Input id={id} type="datetime-local" disabled={!canEdit} value={isoToZonedInput(value as string | null, timeZone)}
          onChange={(e) => {
            // A time that does not exist in the zone (a DST gap) keeps the previous value.
            const next = zonedInputToIso(e.target.value, timeZone);
            if (next !== undefined) set(next);
          }} />
      </Field>
    );
    case "number": return (
      <Field id={id} label={label}>
        <NumberInput id={id} value={(value as number) ?? field.default} min={field.min} max={field.max} onChange={set}
          unit={["overlay", "x", "y"].includes(field.key) ? "%" : undefined} />
      </Field>
    );
  }
}

function IconInput({ label, value, options, onChange }: { label: string; value: TrustIcon; options: readonly TrustIcon[]; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  return (
    <Field label={label}>
      <div role="group" aria-label={label} className="grid grid-cols-8 gap-1">
        {options.map((option) => {
          const Icon = TRUST_ICON[option];
          const on = value === option;
          return (
            <button key={option} type="button" disabled={!canEdit} aria-pressed={on} aria-label={t(`choices.icon.${option}` as never)} title={t(`choices.icon.${option}` as never)}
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

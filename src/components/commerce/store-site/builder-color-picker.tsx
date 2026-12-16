"use client";

/** What opens from a color's swatch: any color, how see-through it is, the shop's palette to follow, and the colors used last. */
import { useState, type CSSProperties, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { HexColorPicker } from "react-colorful";
import { Check, Pipette } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { colorParts, colorValue, isSeeThrough, PALETTE_KEYS, plainColor, resolveColor, solidOn, withOpacity } from "@/lib/commerce/shop-color-value";
import { readableOn } from "@/lib/commerce/shop-templates";
import { cn } from "@/lib/utils";
import { useBuilder } from "./builder-context";
import { recentColors } from "./builder-recent-colors";

/** A color to look at: squares show through one that is see-through. */
export const swatchStyle = (color: string): CSSProperties => ({
  background: isSeeThrough(color) ? `linear-gradient(${color}, ${color}), repeating-conic-gradient(#c4c4c4 0 25%, #ffffff 0 50%) 0 0 / 10px 10px` : color,
});

/** The exact color. What is typed counts as soon as it is a whole one: 6 digits, or 8 with the opacity. `auto`: it may be empty. */
export function HexInput({ id, label, value, plain = false, auto = false, className, onChange, onStart, onEnd }: {
  id?: string; label?: string; value: string; plain?: boolean; auto?: boolean; className?: string; onChange: (v: string | null) => void; onStart?: () => void; onEnd?: () => void;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const [text, setText] = useState<string | null>(null);
  return (
    <Input id={id} aria-label={label} className={cn("font-mono text-xs uppercase placeholder:font-sans placeholder:normal-case", className)} maxLength={plain ? 7 : 9} disabled={!canEdit} spellCheck={false} autoComplete="off"
      value={text ?? value} placeholder={auto ? t("automatic") : undefined} onFocus={onStart} onBlur={() => { setText(null); onEnd?.(); }}
      onChange={(e) => {
        const next = e.target.value.trim().toLowerCase();
        setText(next);
        const color = next.startsWith("#") ? (plain ? plainColor(next) : colorValue(next)) : null;
        if (color) onChange(color);
        else if (auto && !next) onChange(null);
      }} />
  );
}

function Swatches({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p aria-hidden className="text-xs text-muted-foreground">{label}</p>
      <div role="group" aria-label={label} className="flex flex-wrap gap-2 pointer-coarse:gap-1">{children}</div>
    </div>
  );
}

function Swatch({ color, name, on, onPick }: { color: string; name: string; on: boolean; onPick: () => void }) {
  return (
    <button type="button" aria-label={name} title={name} aria-pressed={on} onClick={onPick} style={{ ...swatchStyle(color), color: readableOn(solidOn(color, "#ffffff")) }}
      className="grid size-7 place-items-center rounded-full border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover pointer-coarse:size-11">
      {on && <Check className="size-4" aria-hidden />}
    </button>
  );
}

/** The browser's own color dropper (Chrome, Edge and Opera on computers). */
type Dropper = new () => { open: () => Promise<{ sRGBHex: string }> };
const dropperOf = () => (typeof window === "undefined" ? undefined : (window as Window & { EyeDropper?: Dropper }).EyeDropper);

/** `plain`: a color that cannot follow the palette or be see-through: the palette's own, and the circles of product colors. */
export function ColorPicker({ value, plain, onChange }: { value: string | null; plain: boolean; onChange: (v: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const names = useTranslations("Commerce.storeSite");
  const { theme: { colors } } = useBuilder();
  // As it was when the picker opened: the row does not jump while a color is chosen.
  const [recent] = useState(() => (plain ? [...new Set(recentColors().map((c) => colorParts(c).base))] : recentColors()));
  const { base, key, opacity } = colorParts(value ?? colors.primary);
  const solid = resolveColor(base, colors);
  // Another color stays as see-through as the one before it.
  const pick = (color: string) => onChange(plain ? color : withOpacity(color, opacity));
  const Dropper = dropperOf();
  const drop = async () => {
    if (!Dropper) return;
    try {
      const color = plainColor((await new Dropper().open()).sRGBHex);
      if (color) pick(color);
    } catch { /* closed without a color */ }
  };
  return (
    <div className="w-[216px] space-y-3 pointer-coarse:w-[236px]">
      <HexColorPicker color={solid} onChange={pick} style={{ width: "100%", height: 176 }} />
      <div className="flex items-center gap-2">
        <HexInput label={t("colorCode")} value={value ? resolveColor(value, colors) : ""} plain={plain} className="min-w-0 flex-1" onChange={(v) => { if (v) onChange(v); }} />
        {Dropper && <Button type="button" size="icon" variant="outline" className="shrink-0" aria-label={t("colorDropper")} title={t("colorDropper")} onClick={drop}><Pipette /></Button>}
      </div>
      {!plain && (
        <div className="flex items-center gap-2 text-xs">
          <span aria-hidden className="text-muted-foreground">{t("colorOpacity")}</span>
          <input type="range" min={0} max={100} value={opacity} disabled={!value} aria-label={t("colorOpacity")} aria-valuetext={`${opacity}%`} onChange={(e) => onChange(withOpacity(base, Number(e.target.value)))}
            className="h-7 min-w-0 flex-1 cursor-pointer rounded-md accent-primary outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default pointer-coarse:h-11" />
          <span aria-hidden className="w-9 shrink-0 text-right tabular-nums">{opacity}%</span>
        </div>
      )}
      <Swatches label={t("shopColors")}>
        {PALETTE_KEYS.map((k) => (
          <Swatch key={k} color={colors[k]} name={names(`colors.${k}`)} on={plain ? value === colors[k] : key === k} onPick={() => pick(plain ? colors[k] : `@${k}`)} />
        ))}
      </Swatches>
      {recent.length > 0 && <Swatches label={t("recentColors")}>{recent.map((c) => <Swatch key={c} color={c} name={c} on={c === value} onPick={() => onChange(c)} />)}</Swatches>}
    </div>
  );
}

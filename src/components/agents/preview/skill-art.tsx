import type { CSSProperties, ReactNode } from "react";
import Image from "next/image";
import { Boxes, CalendarCheck, Check, FileText, Heart, MapPin, Package, PackageSearch, Play, Ruler, Ticket, Truck, Wallet } from "lucide-react";
import { cn } from "@/lib/utils";
import styles from "./skill-art.module.css";

type SceneName = "fillDetails" | "salesAgent" | "voiceNotes" | "richReplies" | "memory";
const vars = (v: Record<string, string>) => v as CSSProperties;

/** Two of Apple's system colours light each scene. */
const LIGHT: Record<SceneName, [string, string]> = {
  fillDetails: ["blue", "teal"], salesAgent: ["green", "teal"], voiceNotes: ["pink", "purple"], richReplies: ["orange", "pink"], memory: ["purple", "blue"],
};
const WAVE = [10, 18, 26, 14, 30, 22, 34, 16, 24, 32, 12, 20, 28, 18, 10, 22, 14, 8];

function Art({ on, light, wide, children }: { on: boolean; light: readonly [string, string]; wide?: boolean; children: ReactNode }) {
  return (
    <div aria-hidden data-on={on || undefined} className={cn(styles.art, wide && styles.wide)} style={vars({ "--hue": `var(--tile-${light[0]})`, "--hue-2": `var(--tile-${light[1]})` })}>
      <div className={styles.stage}>{children}</div>
    </div>
  );
}

/** A thing in the scene: where it sits, how far it lifts (z) and when its turn comes (delay). */
function Float({ z = 0, delay = 0, enter, className, children }: { z?: number; delay?: number; enter?: boolean; className?: string; children?: ReactNode }) {
  return <div className={cn(styles.float, enter && styles.enter, className)} style={vars({ "--z": `${z}px`, "--d": `${delay}ms` })}>{children}</div>;
}

const Face = ({ className }: { className?: string }) => (
  <span className={cn("grid shrink-0 place-items-center rounded-full bg-linear-to-b from-[#ffcf9e] to-[#f08a4b] font-semibold text-white", className)}>A</span>
);
const Photo = ({ src, size, className }: { src: string; size: number; className?: string }) => (
  <Image src={`/shop-samples/${src}.webp`} alt="" width={size} height={size} unoptimized className={cn("object-cover", className)} />
);

const SCENES: Record<SceneName, ReactNode> = {
  // What the customer says becomes the contact's details, and the lead moves on.
  fillDetails: (
    <>
      <Float className="inset-y-1 start-10 w-[204px] p-3.5">
        <div className="flex items-center gap-2.5"><Face className="size-9 text-[15px]" /><span className="text-[15px] font-semibold">Asha</span></div>
        <div className="mt-3 space-y-2.5 text-[13px] font-medium">
          {([[MapPin, "Pune", 250], [Wallet, "₹5,000", 450]] as const).map(([Icon, text, d]) => (
            <div key={text} className="flex items-center gap-2 border-t border-separator pt-2.5"><Icon className="size-4 text-muted-foreground" /><span className={styles.fill} style={vars({ "--d": `${d}ms` })}>{text}</span></div>
          ))}
        </div>
      </Float>
      <Float z={46} className={cn(styles.hot, "start-0 top-9 w-24 space-y-1.5 p-3 text-white")}><i className={cn(styles.bar, "bg-white/80")} /><i className={cn(styles.bar, "w-2/3 bg-white/80")} /></Float>
      <Float z={62} delay={650} enter className="end-0 bottom-0 flex items-center gap-1.5 [--r:999px] px-3 py-2">
        <i className="h-1.5 w-6 rounded-full bg-[var(--tile-blue)]" /><i className="h-1.5 w-6 rounded-full bg-[var(--tile-blue)]" /><i className="h-1.5 w-6 rounded-full bg-muted" />
      </Float>
    </>
  ),
  // The cart fills itself, then it is paid.
  salesAgent: (
    <>
      <Float className="inset-y-0 start-6 w-[200px] p-3">
        {([["tote_tan", "₹1,499", 0], ["candle", "₹999", 150]] as const).map(([src, price, d]) => (
          <div key={src} className="flex items-center gap-2.5 border-b border-separator pb-2 not-first:pt-2">
            <Photo src={src} size={40} className="size-10 rounded-[10px] bg-muted" />
            <span className="min-w-0 flex-1"><i className={cn(styles.bar, "w-4/5")} /></span>
            <span className={cn(styles.fill, "text-[12px] font-medium tabular-nums")} style={vars({ "--d": `${d + 200}ms` })}>{price}</span>
          </div>
        ))}
        <p className="pt-2 ps-1 text-[15px] font-semibold tabular-nums">₹2,498</p>
      </Float>
      <Float z={58} delay={500} enter className={cn(styles.hot, "end-0 -bottom-1 flex items-center gap-2 [--r:999px] py-2 ps-2 pe-3.5 text-[13px] font-semibold")}>
        <span className="grid size-6 place-items-center rounded-full bg-white text-[var(--tile-green)]"><Check className="size-4" strokeWidth={3} /></span>₹2,498
      </Float>
    </>
  ),
  // A voice note, then the same words as text.
  voiceNotes: (
    <>
      <Float z={34} className={cn(styles.hot, "start-0 top-4 flex w-[222px] items-center gap-3 [--r:24px] px-3 py-2.5")}>
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white text-[var(--tile-pink)]"><Play className="ms-0.5 size-4 fill-current" /></span>
        <span className={styles.wave}>{WAVE.map((h, i) => <i key={i} style={vars({ "--h": `${h}px`, "--d": `${i * 28}ms` })} />)}</span>
        <span className="text-[12px] font-medium tabular-nums">0:12</span>
      </Float>
      <Float z={8} delay={420} enter className="end-0 bottom-3 w-[190px] space-y-2 p-3.5 text-foreground">
        <i className={styles.bar} /><i className={cn(styles.bar, "w-11/12")} /><i className={cn(styles.bar, "w-3/5")} />
      </Float>
    </>
  ),
  // A photo with buttons under it, and a brochure.
  richReplies: (
    <>
      <Float z={-6} delay={260} enter className="end-1 top-3 flex h-[112px] w-[92px] flex-col gap-2 [--r:12px] p-3">
        <FileText className="size-6 text-[var(--tile-red)]" /><i className={styles.bar} /><i className={cn(styles.bar, "w-3/4")} /><i className={cn(styles.bar, "w-1/2")} />
      </Float>
      <Float z={36} className="start-3 -top-1.5 w-[164px] overflow-hidden [--r:18px]">
        <Photo src="hero-fashion" size={328} className="h-[86px] w-full" />
        <div className="space-y-1.5 px-3 pt-2.5 pb-3 text-foreground"><i className={cn(styles.bar, "w-4/5")} />
          <div className="flex gap-1.5 pt-1"><span className={cn(styles.hot, "h-7 flex-1 rounded-full")} /><span className="h-7 flex-1 rounded-full bg-muted" /></div>
        </div>
      </Float>
      <Float z={74} delay={520} enter className="end-6 bottom-0 grid size-11 place-items-center [--r:999px]"><Heart className="size-5 fill-[var(--tile-red)] text-[var(--tile-red)]" /></Float>
    </>
  ),
  // The customer in the middle, what is remembered around them.
  memory: (
    <>
      <i className={cn(styles.orbit, "size-[112px]")} /><i className={cn(styles.orbit, "h-[172px] w-[236px] opacity-60")} />
      <Float z={24} className="start-1/2 top-1/2 -ms-9 -mt-9 [--r:999px] p-1.5"><Face className="size-[60px] text-[26px]" /></Float>
      {([[Ruler, -96, -34, 44, 46, "blue"], [Heart, 92, -44, 62, 50, "red"], [Package, 104, 40, 30, 42, "orange"], [Truck, -80, 52, 56, 42, "green"]] as const).map(([Icon, x, y, z, size, tone], i) => (
        <div key={tone} className={cn(styles.float, styles.fact)} style={{ ...vars({ "--x": `${x}px`, "--y": `${y}px`, "--z": `${z}px`, "--d": `${i * 110}ms`, color: `var(--tile-${tone})` }), width: size, height: size }}>
          <Icon className="size-1/2" />
        </div>
      ))}
    </>
  ),
};

export function SkillArt({ name, on }: { name: SceneName; on: boolean }) {
  return <Art on={on} light={LIGHT[name]}>{SCENES[name]}</Art>;
}

const SYSTEMS = [["orderStatus", PackageSearch, 28], ["createTicket", Ticket, 122], ["checkStock", Boxes, 28], ["bookSlot", CalendarCheck, 122]] as const;

/** Khaga in the middle, wired to the other systems; a wire lights while its action is on. */
export function ActionsArt({ actions }: { actions: Record<string, boolean> }) {
  return (
    <Art on={Object.values(actions).some(Boolean)} light={["indigo", "blue"]} wide>
      <svg viewBox="0 0 400 150" className="absolute inset-0 size-full overflow-visible">
        {SYSTEMS.map(([key, , y], i) => {
          const x = i < 2 ? 40 : 360;
          return <path key={key} className={styles.wire} data-lit={actions[key] || undefined} d={`M200 75 C ${i < 2 ? 130 : 270} 75, ${i < 2 ? 130 : 270} ${y}, ${x} ${y}`} />;
        })}
      </svg>
      {SYSTEMS.map(([key, Icon, y], i) => (
        <div key={key} className={cn(styles.float, styles.node)} data-lit={actions[key] || undefined} style={{ ...vars({ "--z": actions[key] ? "46px" : "0px" }), left: (i < 2 ? 40 : 360) - 22, top: y - 22 }}><Icon className="size-5" /></div>
      ))}
      <Float z={30} className="start-1/2 top-1/2 -ms-9 -mt-9 grid size-[72px] place-items-center [--r:999px]"><Image src="/brand/khaga-mark-sun-orange.webp" alt="" width={56} height={56} unoptimized className="size-14 object-contain" /></Float>
    </Art>
  );
}

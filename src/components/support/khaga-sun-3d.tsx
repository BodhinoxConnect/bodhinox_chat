"use client";

// The support launcher's Khaga: a small real sun, the same living fire as on the Khaga AI page
// (ai/alive/khaga-fire.tsx), wearing his face and his headset. The eyes blink and look around on hover, and
// while the panel is open the eyes become a chevron. The whole sun floats and tilts in perspective, burns
// harder as the pointer comes near (khaga-reactions.ts sets data-heat) and the mic light glows.
// `mood` changes his face (khaga-support.tsx lets the member pick it in the corner): happy (the usual
// eyes), angry (frowning brows, a redder sun, a little shake), funny (eyes squeezed shut laughing, a big
// open grin with a tongue, tears of joy, a
// giggle), lovely (heart eyes, blushing cheeks, hearts floating up) and shining (star eyes, a brighter
// sun, twinkling sparkles).
// The motion lives in studio.css (.khaga-sun-*, .khaga-mood-*) and stops for reduced-motion users.

import { cn } from "@/lib/utils";
import { KhagaAccessory } from "@/components/agents/khaga-icon";
import { KhagaFire } from "@/components/ai/alive/khaga-fire";

/** Khaga's moods, in the picker's order. */
export const KHAGA_MOODS = ["happy", "angry", "funny", "lovely", "shining"] as const;
export type KhagaMood = (typeof KHAGA_MOODS)[number];

/** His face is dark on the fire, like sunspots. */
const INK = "#1D0802";
/** A small heart centred on (x, y), `s` wide. */
const heart = (x: number, y: number, s: number) => {
  const k = s / 4.4;
  const p = (dx: number, dy: number) => `${(x + (dx - 2.2) * k).toFixed(2)} ${(y + (dy - 1.8) * k).toFixed(2)}`;
  return `M${p(2.2, 0.6)}C${p(2.2, -0.9)} ${p(0, -0.6)} ${p(0, 1.2)}C${p(0, 2.8)} ${p(2.2, 4)} ${p(2.2, 4)}` +
    `C${p(2.2, 4)} ${p(4.4, 2.8)} ${p(4.4, 1.2)}C${p(4.4, -0.6)} ${p(2.2, -0.9)} ${p(2.2, 0.6)}Z`;
};
/** A four-point sparkle centred on (x, y), `r` from centre to tip. */
const sparkle = (x: number, y: number, r: number) => {
  const q = r * 0.27;
  const pts = [[0, -r], [q, -q], [r, 0], [q, q], [0, r], [-q, q], [-r, 0], [-q, -q]];
  return "M" + pts.map(([dx, dy]) => `${(x + dx).toFixed(2)} ${(y + dy).toFixed(2)}`).join("L") + "Z";
};

/** The face for a mood other than happy: eyes (they blink and follow the pointer) and a mouth. */
function MoodFace({ mood }: { mood: Exclude<KhagaMood, "happy"> }) {
  const line = { stroke: INK, strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (mood === "angry")
    return (
      <>
        <g className="khaga-sun-eyes">
          <rect x="18.4" y="21.4" width="3.4" height="6.4" rx="1.7" fill={INK} />
          <rect x="26.2" y="21.4" width="3.4" height="6.4" rx="1.7" fill={INK} />
        </g>
        <g className="khaga-sun-look">
          <path d="M16.8 17.6 22.4 19.9M31.2 17.6 25.6 19.9" {...line} strokeWidth={1.9} />
          <path d="M21 31.4Q24 29.2 27 31.4" {...line} />
        </g>
      </>
    );
  if (mood === "funny")
    return (
      <>
        {/* Laughing: eyes squeezed shut (> <), a big open grin with a tongue, tears of joy. */}
        <g className="khaga-sun-eyes">
          <path d="M17.4 19.6 21.6 22.1 17.4 24.6M30.6 19.6 26.4 22.1 30.6 24.6" {...line} strokeWidth={1.9} fill="none" />
        </g>
        <g className="khaga-sun-look">
          <path d="M18.6 26.2H29.4Q29.4 32.9 24 32.9Q18.6 32.9 18.6 26.2Z" fill={INK} />
          <path d="M20.9 31.1Q24 29.4 27.1 31.1Q25.9 32.7 24 32.7Q22.1 32.7 20.9 31.1Z" fill="#FF6B8A" />
          <path className="khaga-mood-tear" d="M15.4 22.9C16.6 24.4 16.6 25.8 15.4 25.8C14.2 25.8 14.2 24.4 15.4 22.9Z" fill="#7CC8FF" />
          <path className="khaga-mood-tear" style={{ animationDelay: "0.45s" }} d="M32.6 22.9C33.8 24.4 33.8 25.8 32.6 25.8C31.4 25.8 31.4 24.4 32.6 22.9Z" fill="#7CC8FF" />
        </g>
      </>
    );
  if (mood === "lovely")
    return (
      <>
        <g className="khaga-sun-eyes">
          <path d={heart(20, 23.4, 5.2)} fill="#D3124F" />
          <path d={heart(28, 23.4, 5.2)} fill="#D3124F" />
        </g>
        <g className="khaga-sun-look">
          <circle cx="16.9" cy="28.4" r="1.7" fill="#FF3D6E" opacity="0.55" />
          <circle cx="31.1" cy="28.4" r="1.7" fill="#FF3D6E" opacity="0.55" />
          <path d="M21.2 29.4Q24 32 26.8 29.4" {...line} fill="none" />
        </g>
      </>
    );
  return (
    <>
      <g className="khaga-sun-eyes">
        <path d={sparkle(20, 23.6, 3.4)} fill={INK} />
        <path d={sparkle(28, 23.6, 3.4)} fill={INK} />
      </g>
      <g className="khaga-sun-look">
        <path d="M20.6 28.6Q24 32.6 27.4 28.6" {...line} fill="none" />
      </g>
    </>
  );
}

/** Around him: hearts floating up (lovely) or sparkles twinkling (shining). */
function MoodAura({ mood }: { mood: KhagaMood }) {
  if (mood === "lovely")
    return (
      <g aria-hidden="true">
        {[[38, 12, 4, 0], [10, 14, 3.2, 0.8], [42, 26, 2.8, 1.6]].map(([x, y, s, delay]) => (
          <path key={x} className="khaga-mood-float" style={{ animationDelay: `${delay}s` }} d={heart(x, y, s)} fill="#FF5C8A" />
        ))}
      </g>
    );
  if (mood === "shining")
    return (
      <g aria-hidden="true">
        {[[6, 9, 2.6, 0], [42, 11, 3.2, 0.5], [43, 38, 2.4, 1], [5, 36, 2, 1.4]].map(([x, y, r, delay]) => (
          <path key={x} className="khaga-mood-twinkle" style={{ animationDelay: `${delay}s` }} d={sparkle(x, y, r)} fill="#FFD84D" />
        ))}
      </g>
    );
  return null;
}

export function KhagaSun3D({ open = false, mood = "happy", className }: { open?: boolean; mood?: KhagaMood; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("khaga-sun relative block", mood !== "happy" && `khaga-mood-${mood}`, className)}>
    <KhagaFire className="-inset-[14%]" />
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false" className="relative size-full overflow-visible">
      {/* Eyes (or his mood's face), or a chevron while the panel is open. */}
      {mood === "happy" ? (
        <g className={cn("khaga-sun-eyes", open && "khaga-sun-hide")}>
          <rect x="18.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill={INK} />
          <rect x="26.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill={INK} />
        </g>
      ) : (
        <MoodFace mood={mood} />
      )}
      <path className={cn("khaga-sun-chevron", !open && "khaga-sun-hide")} d="M19.5 22.5 24 27l4.5-4.5"
        stroke={INK} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />

      {/* Support Khaga wears its headset; the mic light glows. */}
      <KhagaAccessory character="support" />
      <circle className="khaga-sun-led" cx="19.4" cy="35.4" r="0.8" fill="#FFB25A" />
      <MoodAura mood={mood} />
    </svg>
    </span>
  );
}

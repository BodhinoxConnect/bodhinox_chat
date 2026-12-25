"use client";

// The Khaga sun drawn in 3D for the support launcher: the same mark as KhagaIcon (eight petals,
// cream ring, dark face, two eyes) with light from the top-left. Each petal is shaded, the ring
// and face are domed, and a glass highlight sits on top. The petals turn slowly,
// the eyes blink and look around on hover, and while the panel is open the eyes become a chevron.
// The whole sun floats and tilts in perspective, the petals breathe, a light sweeps across the
// face and the mic light glows.
// `mood` changes his face (khaga-support.tsx lets the member pick it in the corner): happy (the usual
// eyes), angry (frowning brows, a redder sun, a little shake), funny (eyes squeezed shut laughing, a big
// open grin with a tongue, tears of joy, a
// giggle), lovely (heart eyes, blushing cheeks, hearts floating up) and shining (star eyes, a brighter
// sun, twinkling sparkles).
// The motion lives in studio.css (.khaga-sun-*, .khaga-mood-*) and stops for reduced-motion users.

import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { KhagaAccessory } from "@/components/agents/khaga-icon";

const PETAL = "M24 0.5C20.6 4.6 19.4 7.4 24 11.2C28.6 7.4 27.4 4.6 24 0.5Z";

/** Khaga's moods, in the picker's order. */
export const KHAGA_MOODS = ["happy", "angry", "funny", "lovely", "shining"] as const;
export type KhagaMood = (typeof KHAGA_MOODS)[number];

const CREAM = "#FFFAED";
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
  const line = { stroke: CREAM, strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (mood === "angry")
    return (
      <>
        <g className="khaga-sun-eyes">
          <rect x="18.4" y="21.4" width="3.4" height="6.4" rx="1.7" fill={CREAM} />
          <rect x="26.2" y="21.4" width="3.4" height="6.4" rx="1.7" fill={CREAM} />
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
          <path d="M18.6 26.2H29.4Q29.4 32.9 24 32.9Q18.6 32.9 18.6 26.2Z" fill={CREAM} />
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
          <path d={heart(20, 23.4, 5.2)} fill="#FF5C8A" />
          <path d={heart(28, 23.4, 5.2)} fill="#FF5C8A" />
        </g>
        <g className="khaga-sun-look">
          <circle cx="16.9" cy="28.4" r="1.7" fill="#FF8FAB" opacity="0.7" />
          <circle cx="31.1" cy="28.4" r="1.7" fill="#FF8FAB" opacity="0.7" />
          <path d="M21.2 29.4Q24 32 26.8 29.4" {...line} fill="none" />
        </g>
      </>
    );
  return (
    <>
      <g className="khaga-sun-eyes">
        <path d={sparkle(20, 23.6, 3.4)} fill="#FFE58A" />
        <path d={sparkle(28, 23.6, 3.4)} fill="#FFE58A" />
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

export function KhagaSun3D({ open = false, mood = "happy", headset = true, face, className }: { open?: boolean; mood?: KhagaMood; /** Support Khaga wears it; the Khaga AI page (ai/alive) does not. */ headset?: boolean; /** A face of its own in place of the eyes. */ face?: ReactNode; className?: string }) {
  const id = useId().replace(/:/g, "");
  const g = (name: string) => `${id}-${name}`;
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"
      className={cn("khaga-sun overflow-visible", mood !== "happy" && `khaga-mood-${mood}`, className)}>
      <defs>
        <linearGradient id={g("petal")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFC15A" />
          <stop offset="0.55" stopColor="#F28A24" />
          <stop offset="1" stopColor="#C85A12" />
        </linearGradient>
        <radialGradient id={g("ring")} cx="0.36" cy="0.3" r="0.8">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="0.45" stopColor="#FFF4DC" />
          <stop offset="1" stopColor="#F0C98F" />
        </radialGradient>
        <radialGradient id={g("face")} cx="0.38" cy="0.3" r="0.85">
          <stop offset="0" stopColor="#4A4A44" />
          <stop offset="0.5" stopColor="#26261F" />
          <stop offset="1" stopColor="#0E0E0C" />
        </radialGradient>
        <radialGradient id={g("shine")} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.55" />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
        <clipPath id={g("faceClip")}><circle cx="24" cy="24" r="11.4" /></clipPath>
        <linearGradient id={g("sweep")} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity="0" />
          <stop offset="0.5" stopColor="#FFFFFF" stopOpacity="0.32" />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
        <filter id={g("lift")} x="-30%" y="-30%" width="160%" height="170%">
          <feDropShadow dx="0" dy="1.6" stdDeviation="1.6" floodColor="#8A3A06" floodOpacity="0.45" />
        </filter>
      </defs>

      {/* Petals: shaded from light to deep orange, each with a thin highlight edge. */}
      <g className="khaga-sun-petals" filter={`url(#${g("lift")})`}>
        <g className="khaga-sun-pulse">
          {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
            <path key={angle} transform={`rotate(${angle} 24 24)`} d={PETAL} fill={`url(#${g("petal")})`}
              stroke="#FFD99A" strokeOpacity="0.55" strokeWidth="0.5" />
          ))}
        </g>
      </g>

      {/* Domed cream ring and face. */}
      <circle cx="24" cy="24" r="14.6" fill={`url(#${g("ring")})`} stroke="#D96820" strokeWidth="1" filter={`url(#${g("lift")})`} />
      <circle cx="24" cy="24" r="11.4" fill={`url(#${g("face")})`} />
      <circle cx="24" cy="24" r="11.4" fill="none" stroke="#000" strokeOpacity="0.35" strokeWidth="0.6" />

      {/* Eyes (or his mood's face), or a chevron while the panel is open. */}
      {face ?? (mood === "happy" ? (
        <g className={cn("khaga-sun-eyes", open && "khaga-sun-hide")}>
          <rect x="18.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill="#FFFAED" />
          <rect x="26.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill="#FFFAED" />
        </g>
      ) : (
        <MoodFace mood={mood} />
      ))}
      <path className={cn("khaga-sun-chevron", !open && "khaga-sun-hide")} d="M19.5 22.5 24 27l4.5-4.5"
        stroke="#FFFAED" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />

      {/* Glass highlight on the face. */}
      <ellipse cx="20.2" cy="17.8" rx="5.6" ry="3.4" fill={`url(#${g("shine")})`} transform="rotate(-25 20.2 17.8)" />

      {/* A light that sweeps across the face now and then. */}
      <g clipPath={`url(#${g("faceClip")})`}>
        <g transform="rotate(25 24 24)">
          <rect className="khaga-sun-sweep" x="18" y="4" width="7" height="40" fill={`url(#${g("sweep")})`} />
        </g>
      </g>

      {/* Support Khaga wears its headset; the mic light glows. */}
      {headset && (
        <>
          <KhagaAccessory character="support" />
          <circle className="khaga-sun-led" cx="19.4" cy="35.4" r="0.8" fill="#FFB25A" />
        </>
      )}
      <MoodAura mood={mood} />
    </svg>
  );
}

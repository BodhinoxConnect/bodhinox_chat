"use client";

// The Khaga sun drawn in 3D for the support launcher: the same mark as KhagaIcon (eight petals,
// cream ring, dark face, two eyes) with light from the top-left. Each petal is shaded, the ring
// and face are domed, and a glass highlight sits on top. The petals turn slowly (faster on hover),
// the eyes blink and look around on hover, and while the panel is open the eyes become a chevron.
// The whole sun floats and tilts in perspective, the petals breathe, a light sweeps across the
// face and the mic light glows.
// The motion lives in studio.css (.khaga-sun-*) and stops for reduced-motion users.

import { useId } from "react";
import { cn } from "@/lib/utils";
import { KhagaAccessory } from "@/components/agents/khaga-icon";

const PETAL = "M24 0.5C20.6 4.6 19.4 7.4 24 11.2C28.6 7.4 27.4 4.6 24 0.5Z";

export function KhagaSun3D({ open = false, className }: { open?: boolean; className?: string }) {
  const id = useId().replace(/:/g, "");
  const g = (name: string) => `${id}-${name}`;
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false" className={cn("khaga-sun overflow-visible", className)}>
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

      {/* Eyes, or a chevron while the panel is open. */}
      <g className={cn("khaga-sun-eyes", open && "khaga-sun-hide")}>
        <rect x="18.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill="#FFFAED" />
        <rect x="26.2" y="18.6" width="3.6" height="10.4" rx="1.8" fill="#FFFAED" />
      </g>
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
      <KhagaAccessory character="support" />
      <circle className="khaga-sun-led" cx="19.4" cy="35.4" r="0.8" fill="#FFB25A" />
    </svg>
  );
}

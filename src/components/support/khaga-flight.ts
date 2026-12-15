// Khaga's flight between the sidebar's Support button and his corner (khaga-support.tsx), drawn with
// the Web Animations API from frames worked out here: a real curve (a quadratic Bézier arcing up),
// a spin that unwinds, a stretch along his speed, and on landing a damped squash-and-bounce spring.
// Everything is a transform or opacity, so it stays on the compositor. Decorative only.

/** How far the Support button is from Khaga's resting place (px; negative = left / up). */
export type FlightFrom = { fx: number; fy: number };

/** The flight in: land at ~62% of the time, then settle on a spring. */
export const FLY_IN_MS = 720;
/** When he lands, as a share of the flight in (the panel pops out of him then). */
export const LAND_AT = 0.62;
/** The flight home: a little wind-up, then the same curve back. */
export const FLY_HOME_MS = 460;

/** Khaga in the bottom-right corner: his size, his gap from the window's edges and the gap up to the panel (px). */
export const ORB = { size: 64, inset: 24, gap: 12 } as const;

/** Where the panel sits (right/bottom) and where his flight starts (fx/fy: the Support row's centre
 *  relative to his own), from the row's box and the window size. Null on a phone or when the row is
 *  hidden: the panel then fills the screen and he stays away. */
export function orbAnchor(
  row: { left: number; top: number; width: number; height: number } | undefined,
  view: { width: number; height: number },
): { right: number; bottom: number; fx: number; fy: number } | null {
  if (!row || row.width === 0 || view.width < 1024) return null;
  const centre = ORB.inset + ORB.size / 2;
  return {
    right: ORB.inset,
    bottom: ORB.inset + ORB.size + ORB.gap,
    fx: Math.round(row.left + row.width / 2 - (view.width - centre)),
    fy: Math.round(row.top + row.height / 2 - (view.height - centre)),
  };
}

/** The member asked for less motion: Khaga and the panel then simply appear and go. */
export const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const reduced = prefersReducedMotion;

type Pt = { x: number; y: number };
const curve = ({ fx, fy }: FlightFrom) => {
  const dist = Math.hypot(fx, fy);
  // The arc's height grows with the distance, within reason; it always bends upward.
  const lift = Math.min(240, Math.max(90, dist * 0.2));
  const c: Pt = { x: fx * 0.45, y: Math.min(fy, 0) * 0.5 - lift };
  const at = (s: number): Pt => {
    const u = 1 - s;
    return { x: u * u * fx + 2 * u * s * c.x, y: u * u * fy + 2 * u * s * c.y };
  };
  return { at, dist };
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/** One frame: where he is, his spin and size, and his stretch along the way he is moving. */
function frame(p: Pt, spin: number, size: number, stretch: number, angle: number, opacity: number, offset: number): Keyframe {
  const sx = r2(1 + stretch);
  const sy = r2(1 / (1 + stretch));
  return {
    offset: r2(offset * 1000) / 1000,
    opacity: r2(opacity),
    transform:
      `translate(${r2(p.x)}px, ${r2(p.y)}px) rotate(${r2(angle)}deg) scale(${sx}, ${sy}) rotate(${r2(-angle)}deg) ` +
      `rotate(${r2(spin)}deg) scale(${r2(size)})`,
  };
}

/** Out of the Support button, along the arc, into the corner, then a squash-and-bounce spring. */
export function flyIn(el: HTMLElement, from: FlightFrom): Animation | null {
  if (reduced()) return null;
  const { at, dist } = curve(from);
  const frames: Keyframe[] = [];
  const steps = 28;
  const ease = (t: number) => 1 - Math.pow(1 - t, 3); // fast out of the button, easing into the corner
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s = ease(t);
    const p = at(s);
    // Speed (for the stretch and its direction) from a small step along the curve.
    const q = at(Math.min(1, ease(Math.min(1, t + 0.02))));
    const vx = q.x - p.x;
    const vy = q.y - p.y;
    const speed = Math.hypot(vx, vy) / Math.max(1, dist * 0.02);
    const stretch = Math.min(0.28, speed * 0.22) * (1 - s);
    const angle = (Math.atan2(vy, vx) * 180) / Math.PI;
    frames.push(frame(p, -300 * (1 - s), 0.35 + 0.65 * s, stretch, angle, Math.min(1, t * 6), t * LAND_AT));
  }
  // Landing: squash flat, spring back tall, settle (a damped oscillation).
  const settle = 10;
  for (let i = 1; i <= settle; i++) {
    const t = i / settle;
    const wobble = Math.exp(-4.2 * t) * Math.cos(t * Math.PI * 3.2);
    const squash = 0.16 * wobble;
    frames.push({
      offset: r2((LAND_AT + t * (1 - LAND_AT)) * 1000) / 1000,
      opacity: 1,
      transform: `translate(0px, ${r2(Math.max(0, -wobble) * -5)}px) scale(${r2(1 + squash)}, ${r2(1 - squash)})`,
    });
  }
  frames[frames.length - 1] = { offset: 1, opacity: 1, transform: "none" };
  return el.animate(frames, { duration: FLY_IN_MS, easing: "linear", fill: "both" });
}

/** A small crouch, then back along the same arc into the Support button, fading as he arrives. */
export function flyHome(el: HTMLElement, from: FlightFrom, delayMs = 0): Animation | null {
  if (reduced()) return null;
  const { at, dist } = curve(from);
  const windUp = 0.16;
  const frames: Keyframe[] = [
    { offset: 0, opacity: 1, transform: "none" },
    { offset: windUp * 0.6, opacity: 1, transform: "translate(0px, 3px) scale(1.12, 0.86)" },
  ];
  const steps = 22;
  const ease = (t: number) => t * t * (3 - 2 * t); // smoothstep: lift off gently, glide in
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s = 1 - ease(t);
    const p = at(s);
    const q = at(Math.max(0, 1 - ease(Math.min(1, t + 0.02))));
    const vx = q.x - p.x;
    const vy = q.y - p.y;
    const speed = Math.hypot(vx, vy) / Math.max(1, dist * 0.02);
    const stretch = Math.min(0.24, speed * 0.2) * Math.sin(Math.PI * t);
    const angle = (Math.atan2(vy, vx) * 180) / Math.PI;
    frames.push(frame(p, -300 * (1 - s), 0.35 + 0.65 * s, stretch, angle, t < 0.8 ? 1 : 1 - (t - 0.8) / 0.2, windUp + t * (1 - windUp)));
  }
  return el.animate(frames, { duration: FLY_HOME_MS, delay: delayMs, easing: "linear", fill: "both" });
}

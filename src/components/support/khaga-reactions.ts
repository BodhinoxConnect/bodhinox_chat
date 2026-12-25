// Khaga reacts to the pointer while he sits in his corner (khaga-support.tsx): his eyes follow it
// wherever it is; as it comes near he leans toward it and tilts in 3D to face it; under it he grows, his
// eyes open wide, his petals spin up and he gives a little hop; pressed, he squishes and squints happily. Every value runs on a small spring each
// frame, so he moves fluidly and settles on his own. Transforms only (the body's transform, the face's
// separate CSS translate, so it adds to the blink), and the petals' turn speeds up through its playback
// rate, so nothing jumps. Off while he is flying, and for reduced motion.

import { useEffect, type RefObject } from "react";
import { prefersReducedMotion } from "./khaga-flight";
import { KHAGA_MOODS, type KhagaMood } from "./khaga-sun-3d";

/** His next mood: a random one of the others, never the one he has now. */
export function nextMood(now: KhagaMood, random: () => number = Math.random): KhagaMood {
  const others = KHAGA_MOODS.filter((m) => m !== now);
  return others[Math.min(others.length - 1, Math.floor(random() * others.length))];
}

/** Within this many px of his centre he starts to lean and tilt toward the pointer. */
const NEAR = 170;
/** His radius plus a little: the pointer is "on" him. */
const ON = 38;

type Spring = { x: number; v: number; t: number };
const spring = (x = 0): Spring => ({ x, v: 0, t: x });
const clamp = (n: number, lo = -1, hi = 1) => Math.min(hi, Math.max(lo, n));

export function useKhagaReactions(button: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const el = button.current;
    if (!active || !el || prefersReducedMotion()) return;
    const body = el.querySelector<HTMLElement>(".khaga-orb");
    const petals = el.querySelector<SVGElement>(".khaga-sun-petals");
    if (!body) return;

    const s = {
      x: spring(), y: spring(), rx: spring(), ry: spring(), scale: spring(1),
      lookX: spring(), lookY: spring(), spin: spring(1), eyeW: spring(1), eyeH: spring(1),
    };
    let pointer: { x: number; y: number } | null = null;
    let pressed = false;
    let wasOn = false;
    let frame = 0;

    const flying = () => el.getAnimations().some((a) => a.playState === "running");

    const aim = () => {
      const r = el.getBoundingClientRect();
      if (!pointer || flying() || r.width === 0) {
        s.x.t = s.y.t = s.rx.t = s.ry.t = s.lookX.t = s.lookY.t = 0;
        s.scale.t = 1; s.spin.t = 1; s.eyeW.t = 1; s.eyeH.t = 1; wasOn = false;
        return;
      }
      const dx = pointer.x - (r.left + r.width / 2);
      const dy = pointer.y - (r.top + r.height / 2);
      const d = Math.hypot(dx, dy);
      const near = Math.max(0, 1 - d / NEAR);
      const on = d < ON;
      // His face follows the pointer anywhere on screen, a little more the nearer it is.
      // His eyes follow the pointer anywhere on screen, as far as his face allows.
      s.lookX.t = clamp(dx / 260) * 2.6;
      s.lookY.t = clamp(dy / 260) * 2.2;
      // On him: eyes wide open; pressed: a happy squint.
      s.eyeW.t = on ? (pressed ? 1.15 : 1.12) : 1;
      s.eyeH.t = on ? (pressed ? 0.3 : 1.15) : 1;
      // Near: lean toward it (a magnet, at most 10 px) and turn to face it.
      s.x.t = clamp(dx * 0.14 * near, -10, 10);
      s.y.t = clamp(dy * 0.14 * near, -10, 10);
      // The turn shows from further off than the lean (square root), so he notices the pointer early.
      const turn = on ? 1 : Math.sqrt(near);
      s.ry.t = clamp(dx / NEAR) * 26 * turn;
      s.rx.t = -clamp(dy / NEAR) * 26 * turn;
      s.scale.t = on ? (pressed ? 0.88 : 1.1) : 1 + 0.04 * near;
      s.spin.t = on ? 6 : 1 + 2 * near;
      // A happy hop as the pointer arrives on him.
      if (on && !wasOn) { s.y.v -= 3.2; s.scale.v += 0.05; }
      wasOn = on;
    };

    const step = () => {
      frame = 0;
      aim();
      let moving = false;
      for (const [key, sp] of Object.entries(s)) {
        const stiff = key === "spin" ? 0.06 : 0.16;
        const damp = key === "spin" ? 0.8 : 0.72;
        sp.v = (sp.v + (sp.t - sp.x) * stiff) * damp;
        sp.x += sp.v;
        if (Math.abs(sp.v) > 0.001 || Math.abs(sp.t - sp.x) > 0.001) moving = true;
      }
      body.style.transform =
        `perspective(240px) translate(${s.x.x.toFixed(2)}px, ${s.y.x.toFixed(2)}px) ` +
        `rotateX(${s.rx.x.toFixed(2)}deg) rotateY(${s.ry.x.toFixed(2)}deg) scale(${s.scale.x.toFixed(3)})`;
      // Looked up each frame: picking a mood swaps his face. Separate translate and scale properties, so
      // they add to the blink (a transform animation); the brows and mouth (.khaga-sun-look) follow too.
      const look = `${s.lookX.x.toFixed(2)}px ${s.lookY.x.toFixed(2)}px`;
      for (const f of el.querySelectorAll<SVGElement>(".khaga-sun-eyes, .khaga-sun-look")) f.style.translate = look;
      const eyes = el.querySelector<SVGElement>(".khaga-sun-eyes");
      if (eyes) eyes.style.scale = `${s.eyeW.x.toFixed(3)} ${s.eyeH.x.toFixed(3)}`;
      const turn = petals?.getAnimations()[0];
      if (turn) turn.playbackRate = Math.max(0.2, s.spin.x);
      // Keep going while anything moves, or while he is in flight (he reacts once he lands).
      if (moving || flying()) frame = requestAnimationFrame(step);
    };
    const kick = () => { if (!frame) frame = requestAnimationFrame(step); };

    const onMove = (e: PointerEvent) => { pointer = { x: e.clientX, y: e.clientY }; kick(); };
    const onLeave = () => { pointer = null; pressed = false; kick(); };
    const onDown = () => { pressed = true; kick(); };
    const onUp = () => { pressed = false; kick(); };
    window.addEventListener("pointermove", onMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);
    kick();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      body.style.transform = "";
      for (const f of el.querySelectorAll<SVGElement>(".khaga-sun-eyes, .khaga-sun-look")) { f.style.translate = ""; f.style.scale = ""; }
      const turn = petals?.getAnimations()[0];
      if (turn) turn.playbackRate = 1;
    };
  }, [button, active]);
}

// What Khaga does by himself in his corner (khaga-support.tsx). Every few seconds he picks something new:
// a hop, a 3D flip, a somersault, a roll along the floor and back, a little dance, a wave that runs round his
// petals, a burst of light, a look around, a stretch, a wink. Each mood has moves of its own (angry stamps,
// lovely beats like a heart, funny dances, shining glows). He also joins in: he reads along while the member
// types, cheers when a message goes out or an answer comes in, and dozes off when nothing has happened for a
// while, waking with a start. Clicking him plays one of his mood's big moves.
//
// Drawn with the Web Animations API on the separate translate / rotate / scale properties, so every move adds
// to his float (a CSS transform) and to the lean and tilt toward the pointer (khaga-reactions.ts, on his
// wrapper). Only the drawing moves, never the button, so he takes no click meant for the page. Nothing runs
// for reduced motion or in a hidden tab.

import { useCallback, useEffect, useRef, type RefObject } from "react";
import { prefersReducedMotion } from "./khaga-flight";
import type { KhagaMood } from "./khaga-sun-3d";

export type KhagaAction =
  | "hop" | "flip" | "somersault" | "roll" | "dance" | "petalWave" | "bloom" | "lookAround" | "stretch" | "wink"
  | "stamp" | "heartbeat" | "nod" | "cheer";

/** Moves he makes by himself in any mood, then the ones that belong to a mood. */
const COMMON: readonly KhagaAction[] = ["hop", "flip", "somersault", "roll", "petalWave", "lookAround", "stretch"];
const OF_MOOD: Record<KhagaMood, readonly KhagaAction[]> = {
  happy: ["wink", "dance"],
  angry: ["stamp", "stamp"],
  funny: ["dance", "somersault"],
  lovely: ["heartbeat", "heartbeat"],
  shining: ["bloom", "bloom"],
};
/** The big move a click gets, by the mood he turns to. */
const ON_CLICK: Record<KhagaMood, readonly KhagaAction[]> = {
  happy: ["flip", "cheer"],
  angry: ["stamp"],
  funny: ["somersault", "dance"],
  lovely: ["heartbeat", "flip"],
  shining: ["bloom", "cheer"],
};
/** Small moves only, while the member is busy typing. */
const QUIET: readonly KhagaAction[] = ["nod", "lookAround"];

const pick = <T,>(from: readonly T[], random: () => number): T => from[Math.min(from.length - 1, Math.floor(random() * from.length))];

/** His next move by himself: never the one he just made. */
export function nextAction(mood: KhagaMood, last: KhagaAction | null, quiet = false, random: () => number = Math.random): KhagaAction {
  return pick((quiet ? QUIET : [...COMMON, ...OF_MOOD[mood]]).filter((a) => a !== last), random);
}

/** Between two moves of his own (ms), and how long without any sign of the member until he dozes off. */
const REST = { min: 900, more: 1700 } as const;
const DOZE_MS = 40_000;
/** He keeps to small moves this long after a key press. */
const TYPING_MS = 2500;

const SOFT = "cubic-bezier(0.45, 0, 0.55, 1)";
const UP = "cubic-bezier(0.2, 0.7, 0.4, 1)";
const DOWN = "cubic-bezier(0.6, 0, 0.9, 0.5)";
const SPRING = "cubic-bezier(0.3, 1.5, 0.5, 1)";

type Play = (target: Element | null, frames: Keyframe[], options: KeyframeAnimationOptions) => void;

/** A jump of `height` px with a crouch before and a squash after; `turn` spins him in the air. */
function jump(play: Play, sun: Element, shadow: Element | null, height: number, duration: number, turn?: string) {
  const spin = (deg: number) => (turn ? { rotate: `${turn} ${deg}deg` } : {});
  play(sun, [
    { translate: "0 0", scale: "1 1", easing: SOFT, ...spin(0) },
    { offset: 0.16, translate: "0 4px", scale: "1.14 0.82", easing: UP, ...spin(0) },
    { offset: 0.46, translate: `0 ${-height}px`, scale: "0.95 1.07", easing: DOWN, ...spin(200) },
    { offset: 0.74, translate: "0 3px", scale: "1.16 0.82", easing: SPRING, ...spin(360) },
    { offset: 0.88, translate: "0 -3px", scale: "0.97 1.04", easing: SOFT, ...spin(360) },
    { translate: "0 0", scale: "1 1", ...spin(360) },
  ], { duration });
  play(shadow, [{ scale: "1" }, { offset: 0.16, scale: "1.15" }, { offset: 0.46, scale: "0.5" }, { offset: 0.74, scale: "1.2" }, { scale: "1" }], { duration });
}

/** Small warm lights flying out of him. */
function sparks(play: Play, body: HTMLElement, count: number) {
  for (let i = 0; i < count; i++) {
    const dot = document.createElement("span");
    dot.className = "khaga-spark";
    body.append(dot);
    const a = ((i + Math.random() * 0.6) / count) * Math.PI * 2;
    const far = 40 + Math.random() * 16;
    const at = (r: number, fall = 0) => `${(Math.cos(a) * r).toFixed(1)}px ${(Math.sin(a) * r + fall).toFixed(1)}px`;
    const duration = 620 + Math.random() * 320;
    play(dot, [
      { translate: at(20), scale: "0.4", opacity: 0, easing: "cubic-bezier(0.1, 0.7, 0.3, 1)" },
      { offset: 0.25, opacity: 1, scale: "1.1" },
      { translate: at(far, 8), scale: "0", opacity: 0 },
    ], { duration, fill: "both" });
    window.setTimeout(() => dot.remove(), duration + 60);
  }
}

/** Plays one move on Khaga's button and says how long it takes (ms). */
function perform(el: HTMLElement, action: KhagaAction, play: Play): number {
  const sun = el.querySelector<SVGElement>(".khaga-sun");
  const body = el.querySelector<HTMLElement>(".khaga-orb");
  if (!sun || !body) return 0;
  const shadow = el.querySelector(".khaga-orb-shadow");
  const petals = el.querySelector(".khaga-sun-pulse");
  const face = el.querySelectorAll(".khaga-sun-eyes, .khaga-sun-look");
  const look = (frames: Keyframe[], duration: number) => face.forEach((f) => play(f, frames, { duration, easing: SOFT }));

  switch (action) {
    case "hop":
      jump(play, sun, shadow, 15, 820);
      return 820;
    case "flip":
      jump(play, sun, shadow, 20, 1050, "0 1 0");
      return 1050;
    case "somersault":
      jump(play, sun, shadow, 24, 1100, "1 0 0");
      return 1100;
    case "cheer":
      // Two quick jumps with his arms (petals) out and lights flying.
      jump(play, sun, shadow, 22, 760, "0 0 1");
      play(petals, [{ scale: "1" }, { offset: 0.45, scale: "1.22" }, { scale: "1" }], { duration: 760, easing: SOFT });
      sparks(play, body, 12);
      return 900;
    case "roll": {
      // Along the floor like a wheel, a look at the page from there, and back.
      const duration = 2100;
      play(sun, [
        { translate: "0 0", rotate: "0deg", easing: SOFT },
        { offset: 0.06, translate: "4px 0", rotate: "10deg", easing: SOFT },
        { offset: 0.38, translate: "-68px 0", rotate: "-372deg", easing: SOFT },
        { offset: 0.44, translate: "-64px 0", rotate: "-360deg", easing: SOFT },
        { offset: 0.6, translate: "-64px 0", rotate: "-360deg", easing: SOFT },
        { offset: 0.94, translate: "3px 0", rotate: "10deg", easing: SOFT },
        { translate: "0 0", rotate: "0deg" },
      ], { duration });
      play(shadow, [
        { translate: "0 0", easing: SOFT }, { offset: 0.06, translate: "4px 0", easing: SOFT }, { offset: 0.38, translate: "-68px 0", easing: SOFT },
        { offset: 0.44, translate: "-64px 0" }, { offset: 0.6, translate: "-64px 0", easing: SOFT }, { offset: 0.94, translate: "3px 0" }, { translate: "0 0" },
      ], { duration });
      look([{ translate: "0 0" }, { offset: 0.44, translate: "0 0" }, { offset: 0.49, translate: "-2.4px -1.4px" }, { offset: 0.57, translate: "2.2px -1.4px" }, { offset: 0.62, translate: "0 0" }, { translate: "0 0" }], duration);
      return duration;
    }
    case "dance":
      play(sun, [
        { translate: "0 0", rotate: "0deg" }, { translate: "-7px -5px", rotate: "-15deg" }, { translate: "0 1px", rotate: "0deg" },
        { translate: "7px -5px", rotate: "15deg" }, { translate: "0 1px", rotate: "0deg" }, { translate: "-7px -5px", rotate: "-15deg" },
        { translate: "0 1px", rotate: "0deg" }, { translate: "7px -5px", rotate: "15deg" }, { translate: "0 0", rotate: "0deg" },
      ], { duration: 1500, easing: SOFT });
      play(shadow, [{ translate: "0 0" }, { offset: 0.125, translate: "-7px 0" }, { offset: 0.375, translate: "7px 0" }, { offset: 0.625, translate: "-7px 0" }, { offset: 0.875, translate: "7px 0" }, { translate: "0 0" }], { duration: 1500, easing: SOFT });
      return 1500;
    case "petalWave":
      // One petal after another reaches out, twice round. (Scale about his centre, 24 24, written as
      // translate and scale: the petals carry their own rotate, so their origin must stay 0 0.)
      petals?.querySelectorAll("path").forEach((p, i) => {
        const out = (s: number): Keyframe => ({ scale: `${s}`, translate: `${(24 * (1 - s)).toFixed(2)}px ${(24 * (1 - s)).toFixed(2)}px` });
        play(p, [out(1), out(1.26), out(1)], { duration: 460, delay: i * 85, iterations: 1, easing: SOFT });
        play(p, [out(1), out(1.26), out(1)], { duration: 460, delay: 680 + i * 85, iterations: 1, easing: SOFT });
      });
      play(sun, [{ rotate: "0deg" }, { rotate: "-7deg" }, { rotate: "7deg" }, { rotate: "0deg" }], { duration: 1700, easing: SOFT });
      return 1800;
    case "bloom":
      play(petals, [{ scale: "1", easing: SOFT }, { offset: 0.22, scale: "0.8", easing: SPRING }, { offset: 0.6, scale: "1.28", easing: SOFT }, { scale: "1" }], { duration: 1100 });
      play(sun, [{ scale: "1", easing: SOFT }, { offset: 0.22, scale: "0.9", easing: SPRING }, { offset: 0.6, scale: "1.12", easing: SOFT }, { scale: "1" }], { duration: 1100 });
      window.setTimeout(() => sparks(play, body, 14), 260);
      return 1250;
    case "lookAround":
      look([
        { translate: "0 0" }, { offset: 0.14, translate: "-3px -0.6px" }, { offset: 0.34, translate: "-3px -0.6px" },
        { offset: 0.48, translate: "3px -0.6px" }, { offset: 0.68, translate: "3px -0.6px" }, { offset: 0.8, translate: "0 -2.6px" }, { offset: 0.92, translate: "0 -2.6px" }, { translate: "0 0" },
      ], 1900);
      play(sun, [
        { rotate: "0deg" }, { offset: 0.18, rotate: "-12deg" }, { offset: 0.34, rotate: "-12deg" }, { offset: 0.52, rotate: "12deg" }, { offset: 0.68, rotate: "12deg" }, { offset: 0.84, rotate: "0deg" }, { rotate: "0deg" },
      ], { duration: 1900, easing: SOFT });
      return 1900;
    case "stretch":
      play(sun, [
        { scale: "1 1", translate: "0 0" }, { offset: 0.3, scale: "0.86 1.2", translate: "0 -6px" }, { offset: 0.5, scale: "0.86 1.2", translate: "0 -6px" },
        { offset: 0.72, scale: "1.18 0.84", translate: "0 5px" }, { offset: 0.88, scale: "0.97 1.03", translate: "0 -1px" }, { scale: "1 1", translate: "0 0" },
      ], { duration: 1400, easing: SOFT });
      return 1400;
    case "wink": {
      const eye = el.querySelector(".khaga-sun-eyes > rect:last-of-type");
      play(eye, [{ scale: "1 1" }, { offset: 0.2, scale: "1.1 0.14" }, { offset: 0.6, scale: "1.1 0.14" }, { scale: "1 1" }], { duration: 620, easing: SOFT });
      play(sun, [{ rotate: "0deg", translate: "0 0" }, { offset: 0.25, rotate: "12deg", translate: "0 -3px" }, { offset: 0.65, rotate: "12deg", translate: "0 -3px" }, { rotate: "0deg", translate: "0 0" }], { duration: 900, easing: SOFT });
      return 900;
    }
    case "stamp":
      play(sun, [
        { translate: "0 0", scale: "1 1" }, { offset: 0.14, translate: "0 -10px", scale: "0.96 1.06" }, { offset: 0.22, translate: "0 4px", scale: "1.18 0.8" },
        { offset: 0.36, translate: "0 -10px", scale: "0.96 1.06" }, { offset: 0.44, translate: "0 4px", scale: "1.18 0.8" },
        { offset: 0.54, translate: "-3px 0", scale: "1 1" }, { offset: 0.6, translate: "3px 0" }, { offset: 0.66, translate: "-3px 0" }, { offset: 0.72, translate: "3px 0" }, { offset: 0.8, translate: "-1px 0" },
        { translate: "0 0", scale: "1 1" },
      ], { duration: 1300 });
      play(petals, [{ scale: "1" }, { offset: 0.55, scale: "1" }, { offset: 0.7, scale: "1.2" }, { scale: "1" }], { duration: 1300, easing: SOFT });
      return 1300;
    case "heartbeat":
      play(sun, [
        { scale: "1" }, { offset: 0.12, scale: "1.16" }, { offset: 0.24, scale: "0.98" }, { offset: 0.36, scale: "1.22" }, { offset: 0.5, scale: "1" },
        { offset: 0.62, scale: "1.16" }, { offset: 0.74, scale: "0.98" }, { offset: 0.86, scale: "1.2" }, { scale: "1" },
      ], { duration: 1500, easing: SOFT });
      return 1500;
    case "nod":
      // Reading along: his eyes go up to the panel, with two small nods.
      look([{ translate: "0 0" }, { offset: 0.2, translate: "-1.6px -2.8px" }, { offset: 0.5, translate: "1.6px -2.8px" }, { offset: 0.8, translate: "-1.6px -2.8px" }, { translate: "0 0" }], 1300);
      play(sun, [{ translate: "0 0" }, { translate: "0 -4px" }, { translate: "0 1px" }, { translate: "0 -4px" }, { translate: "0 0" }], { duration: 1300, easing: SOFT });
      return 1300;
  }
}

/**
 * Runs Khaga's own moves while he is in his corner (`active`). Returns `act`: play a named move now, or, for
 * "click", one of the big moves of the mood he turns to.
 */
export function useKhagaActions(button: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>, active: boolean, mood: KhagaMood) {
  const moodRef = useRef(mood);
  useEffect(() => { moodRef.current = mood; }, [mood]);
  const actRef = useRef<((action: KhagaAction) => void) | null>(null);

  useEffect(() => {
    const el = button.current;
    if (!active || !el || prefersReducedMotion()) return;
    let running: Animation[] = [];
    let dozing: Animation[] = [];
    let timer = 0;
    let last: KhagaAction | null = null;
    let typedAt = -Infinity;
    let seenAt = performance.now();

    const play: Play = (target, frames, options) => { if (target) running.push(target.animate(frames, options)); };
    const stop = () => { running.forEach((a) => a.cancel()); running = []; };
    const later = (ms: number) => { window.clearTimeout(timer); timer = window.setTimeout(tick, ms); };
    const act = (action: KhagaAction) => {
      stop();
      last = action;
      later(perform(el, action, play) + REST.min + Math.random() * REST.more);
    };
    const wake = () => {
      if (!dozing.length) return;
      dozing.forEach((a) => a.cancel());
      dozing = [];
      el.removeAttribute("data-dozing");
      act("hop");
    };
    const doze = () => {
      stop();
      // Eyes shut, a slow deep breath; the z's float up in studio.css ([data-dozing]).
      el.setAttribute("data-dozing", "");
      el.querySelectorAll(".khaga-sun-eyes").forEach((e) => dozing.push(e.animate({ scale: "1.1 0.12" }, { duration: 500, fill: "forwards", easing: SOFT })));
      const sun = el.querySelector(".khaga-sun");
      if (sun) dozing.push(sun.animate([{ scale: "1 1", rotate: "8deg" }, { scale: "1.05 0.94", rotate: "10deg" }], { duration: 1900, iterations: Infinity, direction: "alternate", easing: SOFT }));
    };
    function tick() {
      const now = performance.now();
      if (document.hidden) return later(3000);
      if (now - seenAt > DOZE_MS) { if (!dozing.length) doze(); return later(3000); }
      act(nextAction(moodRef.current, last, now - typedAt < TYPING_MS));
    }

    const seen = () => { seenAt = performance.now(); wake(); };
    const onInput = () => {
      const first = performance.now() - typedAt > TYPING_MS;
      typedAt = performance.now();
      seen();
      if (first) act("nod");
    };
    const box = panel.current;
    window.addEventListener("pointermove", seen, { passive: true });
    window.addEventListener("keydown", seen);
    box?.addEventListener("input", onInput);
    actRef.current = (action) => { seen(); act(action); };
    later(1500); // Once he has landed.
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", seen);
      window.removeEventListener("keydown", seen);
      box?.removeEventListener("input", onInput);
      actRef.current = null;
      stop();
      dozing.forEach((a) => a.cancel());
      el.removeAttribute("data-dozing");
      el.querySelectorAll(".khaga-spark").forEach((s) => s.remove());
    };
  }, [button, panel, active]);

  return useCallback((action: KhagaAction | "click", as?: KhagaMood) => {
    actRef.current?.(action === "click" ? pick(ON_CLICK[as ?? moodRef.current], Math.random) : action);
  }, []);
}

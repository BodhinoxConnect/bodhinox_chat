'use client';

// Khaga, alive: a real 3D sun (khaga-3d.ts) and how it behaves. Everything it does follows what is really
// happening: petals closed like a bud while the AI is off, petals cupped like ears while someone types, petals
// lighting up one after another while an answer is on its way, petals moving with its voice while its words
// appear, a glance down when there is a button to press. In between it breathes, looks around, stretches, and
// turns its petals towards a pointer that comes near. Every value runs on a small spring, so nothing jumps. It
// stops when hidden or scrolled away and stands still for people who ask for less motion.
// Never give it a mouth: its feelings are in its eyes, head and petals.

import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { createKhaga3D, PETALS, type KhagaPose } from './khaga-3d';
import { KhagaMini } from './khaga-mini';
import styles from './khaga-alive.module.css';

export type KhagaState = 'asleep' | 'idle' | 'listening' | 'thinking' | 'speaking';

/** A value on a spring: `k` is how hard it pulls, `c` how fast it settles (low `c` swings). */
class Spring {
  v = 0;
  constructor(public x: number, private k: number, private c: number) {}
  to(target: number, dt: number) {
    const steps = Math.ceil(dt * 120);
    for (let i = 0; i < steps; i++) {
      this.v += ((target - this.x) * this.k - this.v * this.c) * (dt / steps);
      this.x += this.v * (dt / steps);
    }
    return this.x;
  }
  set(x: number) { this.x = x; this.v = 0; }
}

const OPEN_EYE = { w: 1.8, h: 5, bend: 0 };
const SHUT_EYE = { w: 2.3, h: 0.62, bend: 0.2 };
const GLAD_EYE = { w: 2.5, h: 0.85, bend: -0.24 };
const clamp = (n: number, lo = -1, hi = 1) => Math.min(hi, Math.max(lo, n));

export function KhagaOrb({ state, beat = 0, asking = false, react = null, className }: {
  state: KhagaState;
  /** Goes up with each key typed or press on Khaga. */
  beat?: number;
  /** There is a button under its words: it looks down at it now and then. */
  asking?: boolean;
  /** How the question it was asked ended: a glad nod, or a thoughtful tilt towards a person. */
  react?: 'answered' | 'handover' | null;
  className?: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const stage = useRef<HTMLSpanElement>(null);
  const live = useRef({ state, beat, asking, react });
  const redraw = useRef<(() => void) | null>(null);
  // No WebGL 2 here (or the graphics card dropped it): the flat drawing takes its place.
  const [flat, setFlat] = useState(false);

  useEffect(() => {
    live.current = { state, beat, asking, react };
    redraw.current?.();
  }, [state, beat, asking, react]);

  useEffect(() => {
    const box = root.current;
    if (flat || !box || !stage.current) return;
    const body = createKhaga3D(stage.current, () => setFlat(true));
    if (!body) { setFlat(true); return; }
    const still = window.matchMedia('(prefers-reduced-motion: reduce)');

    const s = {
      yaw: new Spring(0, 70, 13), pitch: new Spring(0.3, 70, 13), roll: new Spring(0, 60, 9),
      y: new Spring(0, 190, 11), scale: new Spring(0.94, 120, 13), squash: new Spring(1, 320, 12),
      wake: new Spring(0, 22, 9), think: new Spring(0, 40, 13), listen: new Spring(0, 60, 14), rate: new Spring(0, 9, 6),
      lookX: new Spring(0, 260, 26), lookY: new Spring(0, 260, 26), voice: new Spring(0, 260, 22),
    };
    const eyes = [0, 1].map(() => ({ w: new Spring(SHUT_EYE.w, 900, 46), h: new Spring(SHUT_EYE.h, 900, 50), bend: new Spring(SHUT_EYE.bend, 700, 46) }));
    const petals = Array.from({ length: PETALS }, () => ({
      open: new Spring(1.1, 95, 10), length: new Spring(0.9, 150, 11), sway: new Spring(0, 80, 7), lit: 0,
    }));
    const pose: KhagaPose = {
      yaw: 0, pitch: 0, roll: 0, y: 0, scale: 1, squash: 1, crown: 0.16, wake: 0, lookX: 0, lookY: 0,
      petals: petals.map(() => ({ open: 0, curl: 0, length: 1, sway: 0, lit: 0 })), eyes: eyes.map(() => ({ ...SHUT_EYE })),
    };
    const pointer = { x: 0, y: 0, at: -1e9 };
    const glance = { x: 0, y: 0, roll: 0, next: 0 };
    // Moments that end by themselves: until when (seconds) each one lasts.
    const until = { glad: 0, wink: 0, wide: 0, nod: 0, button: 0, stretch: 0 };
    let blinkAt = 0; let nextTreat = 0; let nextButton = 0;
    let was = { ...live.current, awake: false };
    let pokes = 0;
    let frame = 0; let last = 0; let visible = true;

    const draw = (ms: number, dt: number, settle: boolean) => {
      const time = ms / 1000;
      const is = live.current;
      const awake = is.state !== 'asleep';
      const typing = is.state === 'listening';
      const thinking = is.state === 'thinking';
      const spring = (one: Spring, target: number) => { if (settle) one.set(target); else one.to(target, dt); return one.x; };

      if (!settle) {
        // Waking up: the bud bursts open with a hop.
        if (awake && !was.awake) { until.wide = time + 0.5; until.glad = time + 1.6; s.y.v += 2.6; s.rate.v += 26; blinkAt = time + 2.4; nextTreat = time + 9; }
        if (is.beat !== was.beat) {
          if (typing) { petals.forEach((p, i) => { p.length.v += 0.9 + 0.5 * Math.sin(i * 2.4 + is.beat); }); s.squash.v -= 0.5; }
          else if (awake) {
            // A press: a squeeze and a hop, each time with a different answer.
            s.squash.v -= 3.4; s.y.v += 2.4;
            const kind = pokes++ % 3;
            if (kind === 0) { until.glad = time + 1.1; s.rate.v += 34; }
            else if (kind === 1) { until.wink = time + 0.75; s.roll.v += 2.6; }
            else { until.wide = time + 0.6; petals.forEach((p, i) => { p.open.v -= 7 + (i % 2) * 2; p.length.v += 2.2; }); }
          } else { s.squash.v -= 1.2; s.roll.v += 0.9; }
        }
        if (is.react && is.react !== was.react) {
          if (is.react === 'answered') { until.nod = time + 0.75; until.glad = time + 1.8; s.y.v += 1.4; }
          else until.wide = time + 0.7;
        }
        if (is.asking && !was.asking) { until.button = time + 1.5; nextButton = time + 7; }
        else if (is.asking && time > nextButton) { until.button = time + 1.1; nextButton = time + 6 + Math.random() * 5; }
        // Now and then, with nothing going on, a stretch or a shake.
        if (is.state === 'idle' && time > nextTreat) {
          if (nextTreat && Math.random() < 0.55) until.stretch = time + 1.1;
          else if (nextTreat) { s.roll.v += 1.8; petals.forEach((p, i) => { p.sway.v += i % 2 ? 2.4 : -2.4; }); }
          nextTreat = time + 9 + Math.random() * 8;
        }
      }
      was = { ...is, awake };

      // Where it looks: the words being typed, up while thinking, its button, a moving pointer, else around the room.
      let gx = 0; let gy = 0; let tilt = 0;
      const r = box.getBoundingClientRect();
      const near = { x: (pointer.x - r.left - r.width / 2) / (r.width / 2), y: (pointer.y - r.top - r.height / 2) / (r.height / 2) };
      const watching = awake && ms - pointer.at < 3500;
      if (typing) { gx = Math.sin(time * 1.7) * 0.35; gy = 1; }
      else if (thinking) { gx = Math.sin(time * 1.3) * 0.75; gy = -0.85; tilt = 0.16; }
      else if (is.react === 'handover') { gx = 0.85; gy = 0.1; tilt = -0.2; }
      else if (time < until.button) { gy = 1; tilt = 0.07; }
      else if (watching) { gx = clamp(near.x / 2.6); gy = clamp(near.y / 2); }
      else if (awake) {
        if (time > glance.next) {
          const ahead = Math.random() < 0.4;
          glance.x = ahead ? 0 : Math.random() * 1.7 - 0.85;
          glance.y = ahead ? 0 : Math.random() * 1.1 - 0.55;
          glance.roll = Math.random() < 0.3 ? (Math.random() < 0.5 ? -0.14 : 0.14) : 0;
          glance.next = time + 1.5 + Math.random() * 2.8;
        }
        gx = glance.x; gy = glance.y; tilt = glance.roll;
      }
      if (settle) { gx = 0; gy = 0; tilt = 0; }
      if (time < until.nod) gy += Math.sin((until.nod - time) / 0.75 * Math.PI * 4) * 0.9;

      const breath = settle ? 0 : Math.sin(time * (awake ? 1.5 : 0.85));
      pose.wake = clamp(spring(s.wake, awake ? 1 : 0), 0, 1);
      const think = spring(s.think, thinking ? 1 : 0);
      const listen = spring(s.listen, typing ? 1 : 0);
      const voice = spring(s.voice, is.state === 'speaking' && !settle ? 0.3 + 0.7 * Math.abs(Math.sin(time * 7.3) * Math.sin(time * 3.1 + 1.2)) : 0);
      // The eyes go first and the head follows.
      pose.lookX = spring(s.lookX, gx * 2.3); pose.lookY = spring(s.lookY, -gy * 1.5);
      pose.yaw = spring(s.yaw, awake ? gx * 0.5 : 0.06); pose.pitch = spring(s.pitch, awake ? gy * 0.34 : 0.3);
      pose.roll = spring(s.roll, awake ? tilt + gx * 0.05 : 0.1);
      pose.y = spring(s.y, breath * 0.035 + (awake ? 0 : -0.08));
      pose.scale = spring(s.scale, (awake ? 1 : 0.93) + breath * (awake ? 0.01 : 0.018) + listen * 0.04 + voice * 0.02);
      pose.squash = clamp(spring(s.squash, 1 + breath * 0.006), 0.7, 1.4);

      // The crown turns; its petals lag behind when it speeds up.
      const speed = s.rate.x;
      spring(s.rate, settle ? 0 : pose.wake * 0.16 + think * 0.9 + voice * 0.3);
      const pull = clamp((s.rate.x - speed) / Math.max(dt, 0.008) * 0.05, -0.5, 0.5);
      pose.crown -= s.rate.x * dt;

      petals.forEach((p, i) => {
        const out = pose.petals[i];
        const angle = Math.PI / 2 + pose.crown - (i / PETALS) * Math.PI * 2;
        // The petals nearest to a pointer beside or on Khaga lean towards it.
        const side = watching && Math.hypot(near.x, near.y) < 1.7 ? Math.max(0, Math.cos(angle - Math.atan2(-near.y, near.x))) ** 3 : 0;
        const wave = settle ? 0 : Math.sin(time * 1.5 - i * 0.79);
        const flare = time < until.stretch ? -0.45 : time < until.wide ? -0.3 : 0;
        out.open = spring(p.open, awake ? 0.05 + wave * 0.055 + listen * 0.42 + side * 0.34 + flare : 1.02 + (i % 2) * 0.12 + breath * 0.05);
        out.curl = 0.16 + (1 - pose.wake) * 0.62 + listen * 0.16;
        const said = voice * (0.55 + 0.45 * Math.sin(time * 9 + i * 2.4));
        out.length = spring(p.length, (awake ? 1 : 0.9) + said * 0.16 + side * 0.07 + (time < until.stretch ? 0.1 : 0));
        out.sway = spring(p.sway, clamp(pull, -0.35, 0.35) + (settle ? 0 : Math.sin(time * 1.1 + i * 1.9) * 0.03 * pose.wake));
        const run = Math.max(0, Math.cos((i / PETALS) * Math.PI * 2 - time * 5)) ** 3;
        out.lit = think * run * 0.85 + said * 0.22;
      });

      // Blinks come at uneven moments, now and then two in a row.
      let blink = false;
      if (awake && !settle) {
        if (time > blinkAt + 0.12) blinkAt = time + (Math.random() < 0.2 ? 0.16 : 2 + Math.random() * 3.6);
        else blink = time > blinkAt;
      }
      eyes.forEach((eye, i) => {
        const glad = !settle && time < until.glad;
        const to = !awake ? SHUT_EYE : glad || (time < until.wink && i === 1) ? GLAD_EYE : blink ? { w: 2.3, h: 0.6, bend: 0 } : OPEN_EYE;
        const size = to !== OPEN_EYE ? 1 : time < until.wide ? 1.16 : typing ? 1.08 : thinking ? 0.82 : is.react === 'handover' ? 0.88 : 1;
        pose.eyes[i] = { w: spring(eye.w, to.w * (size > 1.1 ? 1.15 : 1)), h: Math.max(0.4, spring(eye.h, to.h * size)), bend: spring(eye.bend, to.bend) };
      });

      body.draw(pose);
      box.style.setProperty('--khaga-glow', (0.12 + pose.wake * 0.66 + voice * 0.22).toFixed(2));
      box.style.setProperty('--khaga-lift', clamp(pose.y * 1.6, -0.2, 0.7).toFixed(3));
    };

    const loop = (ms: number) => {
      frame = requestAnimationFrame(loop);
      const dt = Math.min((ms - last) / 1000, 0.05);
      last = ms;
      if (dt > 0) draw(ms, dt, false);
    };
    const run = () => {
      cancelAnimationFrame(frame);
      if (still.matches) { redraw.current = () => draw(0, 0, true); draw(0, 0, true); return; }
      redraw.current = null;
      if (visible && !document.hidden) { last = performance.now(); frame = requestAnimationFrame(loop); }
    };

    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; run(); });
    seen.observe(box);
    const resized = new ResizeObserver(() => redraw.current?.());
    resized.observe(box);
    const move = (e: PointerEvent) => { pointer.x = e.clientX; pointer.y = e.clientY; pointer.at = performance.now(); };
    window.addEventListener('pointermove', move, { passive: true });
    document.addEventListener('visibilitychange', run);
    still.addEventListener('change', run);
    run();
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      resized.disconnect();
      window.removeEventListener('pointermove', move);
      document.removeEventListener('visibilitychange', run);
      still.removeEventListener('change', run);
      redraw.current = null;
      body.destroy();
    };
  }, [flat]);

  return (
    <span ref={root} aria-hidden data-state={state} className={cn(styles.orb, className)}>
      {flat
        ? <KhagaMini state={state === 'asleep' || state === 'thinking' ? state : 'idle'} className={styles.flat} />
        : <span ref={stage} className={styles.body} />}
    </span>
  );
}

'use client';

// Khaga, alive: the same 3D sun as the support launcher (support/khaga-sun-3d.tsx), large and without the
// headset, and with a face that can smile, talk and sleep. Everything it does follows what is really happening: petals folded and eyes shut while the AI is
// off, eyes on the words while someone types, petals lighting up one after another while an answer is on its
// way, petals pulsing while its words appear. It stops when hidden or scrolled away and stands still for
// people who ask for less motion.

import { useEffect, useId, useRef } from 'react';
import { KhagaSun3D } from '@/components/support/khaga-sun-3d';
import { cn } from '@/lib/utils';
import styles from './khaga-alive.module.css';

export type KhagaState = 'asleep' | 'idle' | 'listening' | 'thinking' | 'speaking';

const CREAM = '#FFFAED';

export function KhagaOrb({ state, beat = 0, className }: {
  state: KhagaState;
  /** Goes up with each key typed or press on Khaga: the petals jump once. */
  beat?: number;
  className?: string;
}) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const live = useRef({ state, beat });
  const redraw = useRef<(() => void) | null>(null);

  useEffect(() => {
    live.current = { state, beat };
    redraw.current?.();
  }, [state, beat]);

  useEffect(() => {
    const box = root.current;
    const eyes = box?.querySelector<SVGGElement>('.khaga-sun-eyes');
    const crown = box?.querySelector<SVGGElement>('.khaga-sun-petals');
    const pulse = box?.querySelector<SVGGElement>('.khaga-sun-pulse');
    const lids = [...(eyes?.querySelectorAll('rect') ?? [])];
    const closed = box?.querySelector<SVGPathElement>('[data-closed]');
    const mouth = box?.querySelector<SVGPathElement>('[data-mouth]');
    if (!box || !eyes || !crown || !pulse || !closed || !mouth) return;
    const petals = [...pulse.querySelectorAll('path')];
    const still = window.matchMedia('(prefers-reduced-motion: reduce)');

    // Eased values: where it is now, moving towards what the state asks for.
    const now = { wake: 0, think: 0, level: 0, x: 0, y: 0, open: 0.1, wide: 1.4, smile: 1, talk: 0 };
    const pointer = { x: 0, y: 0, at: -1e9 };
    const glance = { x: 0, y: 0, next: 0 };
    let blinkAt = 1.4;
    let lastBeat = live.current.beat;
    let wasAwake = false;
    let frame = 0;
    let last = 0;
    let visible = true;

    const draw = (ms: number, dt: number, settle: boolean) => {
      const time = ms / 1000;
      const { state: mood, beat: b } = live.current;
      const awake = mood !== 'asleep';
      const ease = (from: number, to: number, speed: number) => (settle ? to : from + (to - from) * (1 - Math.exp(-dt * speed)));
      now.wake = ease(now.wake, awake ? 1 : 0, 3);
      now.think = ease(now.think, mood === 'thinking' ? 1 : 0, 4);
      // Waking up is one jump of the petals that settles.
      if (awake !== wasAwake) { wasAwake = awake; if (awake && !settle) now.level = 1; }
      if (b !== lastBeat) { lastBeat = b; if (!settle) now.level = Math.min(1, now.level + 0.5); }
      const voice = mood === 'speaking' && !settle
        ? 0.25 + 0.75 * Math.abs(Math.sin(time * 7.3) * Math.sin(time * 3.1 + 1.2)) : 0;
      now.level = ease(now.level, voice, voice > now.level ? 14 : 3.5);

      // Where it looks: at the words being typed, up while thinking, at a moving pointer, else around the room.
      let gx = 0; let gy = 0;
      if (mood === 'listening') { gx = Math.sin(time * 1.7) * 0.3; gy = 1; }
      else if (mood === 'thinking') { gx = Math.sin(time * 1.5) * 0.8; gy = -0.8; }
      else if (awake && ms - pointer.at < 3500) {
        const r = box.getBoundingClientRect();
        gx = Math.max(-1, Math.min(1, (pointer.x - r.left - r.width / 2) / 420));
        gy = Math.max(-1, Math.min(1, (pointer.y - r.top - r.height / 2) / 320));
      } else if (awake) {
        if (time > glance.next) {
          const ahead = Math.random() < 0.45;
          glance.x = ahead ? 0 : Math.random() * 1.6 - 0.8;
          glance.y = ahead ? 0 : Math.random() * 0.9 - 0.4;
          glance.next = time + 1.6 + Math.random() * 3;
        }
        gx = glance.x; gy = glance.y;
      }
      if (settle) { gx = 0; gy = 0; }
      now.x = ease(now.x, gx, 9);
      now.y = ease(now.y, gy, 9);

      // Blinks come at uneven moments, now and then two in a row.
      let lid = awake ? (mood === 'listening' ? 1.08 : mood === 'thinking' ? 0.82 : 1) : 0;
      if (awake && !settle) {
        if (time > blinkAt + 0.13) blinkAt = time + (Math.random() < 0.2 ? 0.16 : 2 + Math.random() * 4);
        else if (time > blinkAt) lid = 0;
      }
      now.open = ease(now.open, lid, 26);
      eyes.style.translate = `${(now.x * 2).toFixed(2)}px ${(now.y * 1.3).toFixed(2)}px`;
      // The head follows the eyes.
      box.style.transform = `perspective(700px) rotateX(${(-now.y * 9).toFixed(2)}deg) rotateY(${(now.x * 13).toFixed(2)}deg)`;
      // A lid closes by getting shorter and a little wider, always round at the ends.
      const tall = Math.max(1.3, 9.2 * now.open);
      const broad = 3.6 + (1 - Math.min(1, now.open)) * 0.9;
      lids.forEach((lid, i) => {
        lid.setAttribute('x', ((i ? 28 : 20) - broad / 2).toFixed(2));
        lid.setAttribute('y', (22 - tall / 2).toFixed(2));
        lid.setAttribute('width', broad.toFixed(2));
        lid.setAttribute('height', tall.toFixed(2));
        lid.setAttribute('rx', (Math.min(broad, tall) / 2).toFixed(2));
        lid.style.opacity = now.wake.toFixed(2);
      });
      closed.style.opacity = (1 - now.wake).toFixed(2);
      // The mouth: a small smile, wider when pressed, thoughtful while thinking, moving with its words.
      const [wide, smile] = mood === 'asleep' ? [1.1, 0.8] : mood === 'thinking' ? [1.3, 0.2] : mood === 'listening' ? [2, 1.8] : [2.7, 2.8];
      now.wide = ease(now.wide, wide + (mood === 'speaking' ? 0 : now.level * 0.8), 9);
      now.smile = ease(now.smile, smile + (mood === 'speaking' ? 0 : now.level * 1.2), 9);
      now.talk = ease(now.talk, mood === 'speaking' ? now.level * 4.6 : 0, 20);
      const [l, r2, m] = [24 - now.wide, 24 + now.wide, 30 - now.talk * 0.12];
      mouth.setAttribute('d', `M${l.toFixed(2)} ${m.toFixed(2)}Q24 ${(m + now.smile).toFixed(2)} ${r2.toFixed(2)} ${m.toFixed(2)}Q24 ${(m + now.smile + now.talk).toFixed(2)} ${l.toFixed(2)} ${m.toFixed(2)}Z`);

      pulse.style.scale = (0.84 + now.wake * 0.16 + now.level * 0.07).toFixed(3);
      petals.forEach((petal, i) => {
        const lit = Math.max(0, Math.cos((i / petals.length) * Math.PI * 2 - time * 5)) ** 2;
        petal.style.opacity = (settle ? 1 : 1 - now.think * 0.7 * (1 - lit)).toFixed(2);
      });
      const turn = crown.getAnimations()[0];
      if (turn) turn.playbackRate = 0.15 + now.wake * 0.85 + now.think * 1.5 + now.level * 1.5;
      box.style.setProperty('--khaga-glow', (0.12 + now.wake * 0.68 + now.level * 0.2).toFixed(2));
    };

    const loop = (ms: number) => {
      frame = requestAnimationFrame(loop);
      const dt = Math.min((ms - last) / 1000, 0.1);
      last = ms;
      draw(ms, dt, false);
    };
    const run = () => {
      cancelAnimationFrame(frame);
      if (still.matches) { redraw.current = () => draw(0, 0, true); draw(0, 0, true); return; }
      redraw.current = null;
      if (visible && !document.hidden) { last = performance.now(); frame = requestAnimationFrame(loop); }
    };

    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; run(); });
    seen.observe(box);
    const move = (e: PointerEvent) => { pointer.x = e.clientX; pointer.y = e.clientY; pointer.at = performance.now(); };
    window.addEventListener('pointermove', move, { passive: true });
    document.addEventListener('visibilitychange', run);
    still.addEventListener('change', run);
    run();
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      window.removeEventListener('pointermove', move);
      document.removeEventListener('visibilitychange', run);
      still.removeEventListener('change', run);
      redraw.current = null;
    };
  }, []);

  return (
    <span ref={root} aria-hidden data-state={state} className={cn(styles.orb, className)}>
      <KhagaSun3D headset={false} className={styles.sun} face={(
        <>
          {/* The petals' light on the lower half of the glass. */}
          <defs>
            <radialGradient id={`${id}-warm`} cx="0.5" cy="1.02" r="0.62">
              <stop stopColor="#FF9A3C" stopOpacity="0.62" />
              <stop offset="0.5" stopColor="#F2701C" stopOpacity="0.2" />
              <stop offset="1" stopColor="#F2701C" stopOpacity="0" />
            </radialGradient>
          </defs>
          <circle cx="24" cy="24" r="11.4" fill={`url(#${id}-warm)`} className={styles.warm} />
          <g className="khaga-sun-eyes" fill={CREAM}>
            <rect x="18.2" y="17.4" width="3.6" height="9.2" rx="1.8" />
            <rect x="26.2" y="17.4" width="3.6" height="9.2" rx="1.8" />
            <path data-closed d="M17.8 22Q20 24.4 22.2 22M25.8 22Q28 24.4 30.2 22" fill="none" stroke={CREAM} strokeWidth="1.3" strokeLinecap="round" opacity="0" />
            <path data-mouth d="M21.3 30Q24 32.8 26.7 30Q24 32.8 21.3 30Z" stroke={CREAM} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </>
      )} />
    </span>
  );
}

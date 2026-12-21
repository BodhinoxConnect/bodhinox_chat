'use client';

// Khaga, alive: a sunrise inside a ball of dark glass (Khaga is a sun; the light line is the look of Apple's
// current Siri). The glass is one small WebGL picture; the two eyes sit over it. Everything it does follows
// what is really happening: asleep while the AI is off, listening while someone types, thinking while an
// answer is on its way, speaking while its words appear. It stops drawing when hidden or scrolled away and
// stands still for people who ask for less motion.

import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { FRAGMENT, VERTEX } from './khaga-orb-shader';
import styles from './khaga-alive.module.css';

export type KhagaState = 'asleep' | 'idle' | 'listening' | 'thinking' | 'speaking';

const UNIFORMS = ['uTime', 'uWake', 'uListen', 'uThink', 'uSpeak', 'uLevel', 'uGaze'] as const;

function createGlass(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const u = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)]));
  return { gl, u };
}

export function KhagaOrb({ state, beat = 0, className }: {
  state: KhagaState;
  /** Goes up with each key typed or press on the orb: the light jumps once. */
  beat?: number;
  className?: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const eyes = useRef<HTMLSpanElement>(null);
  const live = useRef({ state, beat });
  const redraw = useRef<(() => void) | null>(null);

  useEffect(() => {
    live.current = { state, beat };
    redraw.current?.();
  }, [state, beat]);

  useEffect(() => {
    const box = root.current;
    const canvas = canvasRef.current;
    const face = eyes.current;
    if (!box || !canvas || !face) return;
    const glass = createGlass(canvas);
    box.dataset.glass = glass ? 'on' : 'off';
    const still = window.matchMedia('(prefers-reduced-motion: reduce)');

    // Eased values: where the look is now, moving towards what the state asks for.
    const now = { wake: 0, listen: 0, think: 0, speak: 0, level: 0, x: 0, y: 0, open: 0 };
    const pointer = { x: 0, y: 0, at: -1e9 };
    const glance = { x: 0, y: 0, next: 0 };
    let blinkAt = 1.4;
    let lastBeat = live.current.beat;
    let wasAwake = false;
    let frame = 0;
    let last = 0;
    let visible = true;

    const size = () => {
      const side = Math.round(canvas.clientWidth * Math.min(window.devicePixelRatio || 1, 1.75));
      if (side && canvas.width !== side) { canvas.width = side; canvas.height = side; glass?.gl.viewport(0, 0, side, side); }
    };

    const draw = (ms: number, dt: number, settle: boolean) => {
      const time = ms / 1000;
      const { state: mood, beat: b } = live.current;
      const awake = mood !== 'asleep';
      const ease = (from: number, to: number, speed: number) => (settle ? to : from + (to - from) * (1 - Math.exp(-dt * speed)));
      now.wake = ease(now.wake, awake ? 1 : 0, 2.2);
      now.listen = ease(now.listen, mood === 'listening' ? 1 : 0, 5);
      now.think = ease(now.think, mood === 'thinking' ? 1 : 0, 4);
      now.speak = ease(now.speak, mood === 'speaking' ? 1 : 0, 5);
      // Waking up is one burst of light that settles.
      if (awake !== wasAwake) { wasAwake = awake; if (awake && !settle) now.level = 1; }
      if (b !== lastBeat) { lastBeat = b; now.level = Math.min(1, now.level + 0.55); }
      const voice = mood === 'speaking' && !settle
        ? 0.35 + 0.65 * Math.abs(Math.sin(time * 7.3) * Math.sin(time * 3.1 + 1.2)) : 0;
      now.level = ease(now.level, voice, voice > now.level ? 14 : 2.6);

      // Where it looks: at the words being typed, up while thinking, at a moving pointer, else around the room.
      let gx = 0; let gy = 0;
      if (mood === 'listening') { gx = Math.sin(time * 1.7) * 0.25; gy = 0.85; }
      else if (mood === 'thinking') { gx = Math.sin(time * 1.5) * 0.8; gy = -0.7; }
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
      let lid = awake ? (mood === 'listening' ? 1.14 : mood === 'thinking' ? 0.72 : 1) : 0.1;
      if (awake && !settle) {
        if (time > blinkAt + 0.13) blinkAt = time + (Math.random() < 0.2 ? 0.16 : 2 + Math.random() * 4);
        else if (time > blinkAt) lid = 0.08;
      }
      now.open = ease(now.open, lid, 26);
      const breath = settle ? 0 : Math.sin(time * (awake ? 1.5 : 0.8));
      const w = canvas.clientWidth;
      face.style.transform = `translate(${now.x * w * 0.062}px, ${now.y * w * 0.042 + breath * w * 0.004}px) scaleY(${now.open})`;
      face.style.opacity = String(0.35 + now.wake * 0.65);
      box.style.setProperty('--khaga-breath', String(1 + breath * 0.012 + now.level * 0.025));

      if (glass) {
        const { gl, u } = glass;
        gl.uniform1f(u.uTime, settle ? 8 : time % 1000);
        gl.uniform1f(u.uWake, now.wake);
        gl.uniform1f(u.uListen, now.listen);
        gl.uniform1f(u.uThink, now.think);
        gl.uniform1f(u.uSpeak, now.speak);
        gl.uniform1f(u.uLevel, now.level);
        gl.uniform2f(u.uGaze, now.x, now.y);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };

    const loop = (ms: number) => {
      frame = requestAnimationFrame(loop);
      // Half speed while nothing happens.
      const calm = live.current.state === 'idle' || live.current.state === 'asleep';
      if (calm && ms - last < 30) return;
      const dt = Math.min((ms - last) / 1000, 0.1);
      last = ms;
      draw(ms, dt, false);
    };
    const run = () => {
      cancelAnimationFrame(frame);
      size();
      if (still.matches) { redraw.current = () => draw(0, 0, true); draw(0, 0, true); return; }
      redraw.current = null;
      if (visible && !document.hidden) { last = performance.now(); frame = requestAnimationFrame(loop); }
    };

    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; run(); });
    seen.observe(box);
    const resized = new ResizeObserver(() => run());
    resized.observe(canvas);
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
    };
  }, []);

  return (
    <span ref={root} aria-hidden data-state={state} className={cn(styles.orb, className)}>
      <canvas ref={canvasRef} className={styles.glass} />
      <span ref={eyes} className={styles.eyes}><i /><i /></span>
    </span>
  );
}

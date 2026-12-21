'use client';

// The fire of the living Khaga (khaga-orb-shader.ts) on its own, without eyes: the body of the floating
// support Khaga (khaga-sun-3d.tsx). The ball fills half the box; the rest is flames and glow. Its parent may
// set data-heat (0 to 1) to stir it up. Stops while hidden and stands still for reduced motion.

import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { FRAGMENT, VERTEX } from './khaga-orb-shader';
import styles from './khaga-alive.module.css';

const UNIFORMS = ['uTime', 'uWake', 'uListen', 'uThink', 'uSpeak', 'uLevel', 'uGaze'] as const;

/** The burning sun on a canvas; null without WebGL. */
export function createGlass(canvas: HTMLCanvasElement) {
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

export function KhagaFire({ className }: { className?: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const box = root.current;
    const canvas = canvasRef.current;
    if (!box || !canvas) return;
    const glass = createGlass(canvas);
    box.dataset.glass = glass ? 'on' : 'off';
    if (!glass) return;
    const { gl, u } = glass;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    let last = 0;
    let time = 8;
    let level = 0;
    let visible = true;

    const draw = () => {
      const side = Math.round(canvas.clientWidth * Math.min(window.devicePixelRatio || 1, 2));
      if (!side) return;
      if (canvas.width !== side) { canvas.width = side; canvas.height = side; gl.viewport(0, 0, side, side); }
      gl.uniform1f(u.uTime, time % 1000);
      gl.uniform1f(u.uWake, 1);
      gl.uniform1f(u.uLevel, level);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const loop = (ms: number) => {
      frame = requestAnimationFrame(loop);
      if (ms - last < 30) return;
      const dt = Math.min((ms - last) / 1000, 0.1);
      last = ms;
      const heat = Number(box.parentElement?.dataset.heat) || 0;
      level += (heat * 0.7 - level) * (1 - Math.exp(-dt * 5));
      time += dt * (1 + level * 1.4);
      draw();
    };
    const run = () => {
      cancelAnimationFrame(frame);
      if (still.matches) draw();
      else if (visible && !document.hidden) { last = performance.now(); frame = requestAnimationFrame(loop); }
    };
    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; run(); });
    seen.observe(box);
    document.addEventListener('visibilitychange', run);
    still.addEventListener('change', run);
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      document.removeEventListener('visibilitychange', run);
      still.removeEventListener('change', run);
    };
  }, []);

  return <span ref={root} aria-hidden className={cn(styles.fire, className)}><canvas ref={canvasRef} className={styles.glass} /></span>;
}

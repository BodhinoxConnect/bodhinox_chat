// Khaga's flight (khaga-flight.ts): where the panel and his flight start come from the Support row's box,
// the flight frames run from the row into his corner and back, and reduced motion skips the flight.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLY_HOME_MS, FLY_IN_MS, ORB, flyHome, flyIn, orbAnchor, prefersReducedMotion } from './khaga-flight';

const view = { width: 1440, height: 900 };
const centre = ORB.inset + ORB.size / 2;

/** A stand-in element that records what it was asked to animate. */
function fakeEl() {
  const calls: { frames: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  const el = {
    animate: (frames: Keyframe[], options: KeyframeAnimationOptions) => {
      calls.push({ frames, options });
      return { cancel: () => undefined } as unknown as Animation;
    },
  } as unknown as HTMLElement;
  return { el, calls };
}
const reduce = (on: boolean) => vi.stubGlobal('window', { matchMedia: () => ({ matches: on }) });
const translate = (frame: Keyframe) => {
  const m = /^translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(String(frame.transform));
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('orbAnchor', () => {
  it('puts the panel above Khaga in the bottom-right corner and starts his flight at the row', () => {
    const row = { left: 12, top: 800, width: 200, height: 36 };
    expect(orbAnchor(row, view)).toEqual({
      right: ORB.inset,
      bottom: ORB.inset + ORB.size + ORB.gap,
      fx: Math.round(12 + 100 - (1440 - centre)),
      fy: Math.round(800 + 18 - (900 - centre)),
    });
  });

  it('flies left and up from the corner (negative offsets) for a row in the sidebar', () => {
    const a = orbAnchor({ left: 8, top: 600, width: 40, height: 40 }, view);
    expect(a!.fx).toBeLessThan(0);
    expect(a!.fy).toBeLessThan(0);
  });

  it('has no corner on a phone, or when the row is missing or hidden', () => {
    const row = { left: 12, top: 800, width: 200, height: 36 };
    expect(orbAnchor(row, { width: 1023, height: 900 })).toBeNull();
    expect(orbAnchor(undefined, view)).toBeNull();
    expect(orbAnchor({ ...row, width: 0 }, view)).toBeNull();
  });
});

describe('flyIn and flyHome', () => {
  const from = { fx: -1300, fy: -120 };

  it('flies in from the row, arcing above both ends, and settles in his corner', () => {
    reduce(false);
    const { el, calls } = fakeEl();
    expect(flyIn(el, from)).not.toBeNull();
    const { frames, options } = calls[0];
    expect(options.duration).toBe(FLY_IN_MS);
    expect(translate(frames[0])).toEqual({ x: from.fx, y: from.fy });
    expect(frames[0].opacity).toBe(0);
    expect(frames.at(-1)).toEqual({ offset: 1, opacity: 1, transform: 'none' });
    const ys = frames.map(translate).filter((p) => p !== null).map((p) => p!.y);
    expect(Math.min(...ys)).toBeLessThan(Math.min(from.fy, 0));
    const offsets = frames.map((f) => f.offset as number);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it('flies home from his corner back to the row, fading out on arrival', () => {
    reduce(false);
    const { el, calls } = fakeEl();
    expect(flyHome(el, from, 40)).not.toBeNull();
    const { frames, options } = calls[0];
    expect(options).toMatchObject({ duration: FLY_HOME_MS, delay: 40 });
    expect(frames[0]).toMatchObject({ offset: 0, opacity: 1, transform: 'none' });
    const last = frames.at(-1)!;
    expect(last.offset).toBe(1);
    expect(last.opacity).toBe(0);
    expect(translate(last)).toEqual({ x: from.fx, y: from.fy });
  });

  it('skips both flights for reduced motion, so he simply appears and goes', () => {
    reduce(true);
    expect(prefersReducedMotion()).toBe(true);
    const { el, calls } = fakeEl();
    expect(flyIn(el, from)).toBeNull();
    expect(flyHome(el, from)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('treats a server render (no window) as full motion off', () => {
    expect(prefersReducedMotion()).toBe(false);
  });
});

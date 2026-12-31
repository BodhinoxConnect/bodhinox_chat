/**
 * Runs one component function with its own state and effects, for tests of what happens over time: the unit tests have
 * no DOM. Use it with `vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()))`.
 * Outside mount() the hooks are React's own.
 */
type React = typeof import('react');
type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: unknown };

let slots: Slot[] | null = null;
let at = 0;
let dirty = false;
let effects: (() => void)[] = [];

const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const slot = (first: () => Slot): Slot => (slots![at++] ??= first());

const fake = {
  useState(initial: unknown) {
    const own = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [own.value, (next: unknown) => {
      const value = typeof next === 'function' ? next(own.value) : next;
      if (!Object.is(value, own.value)) { own.value = value; dirty = true; }
    }];
  },
  useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
  useMemo(make: () => unknown, deps?: readonly unknown[]) {
    const own = slot(() => ({}));
    if (!same(own.deps, deps)) { own.value = make(); own.deps = deps; }
    return own.value;
  },
  useCallback: (fn: unknown, deps?: readonly unknown[]) => fake.useMemo(() => fn, deps),
  useEffect(run: () => unknown, deps?: readonly unknown[]) {
    const own = slot(() => ({}));
    if (same(own.deps, deps)) return;
    own.deps = deps;
    effects.push(() => { if (typeof own.cleanup === 'function') own.cleanup(); own.cleanup = run(); });
  },
};

export function withRunner(react: React): React {
  const hooks = Object.fromEntries(Object.entries(fake).map(([name, hook]) =>
    [name, (...args: unknown[]) => ((slots ? hook : react[name as 'useMemo']) as (...a: unknown[]) => unknown)(...args)]));
  return { ...react, ...hooks } as React;
}

/** `result()` is what the component returned last; `settle()` lets promises finish and renders again as needed. */
export function mount<T>(component: () => T) {
  const own: Slot[] = [];
  let last: T;
  const render = () => {
    do {
      dirty = false;
      slots = own; at = 0;
      try { last = component(); } finally { slots = null; }
      const due = effects;
      effects = [];
      due.forEach((effect) => effect());
    } while (dirty);
  };
  render();
  return {
    result: () => last,
    /** After the test changed what the component reads. */
    rerender: render,
    async settle() {
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (dirty) render();
      }
    },
    unmount: () => own.forEach((s) => { if (typeof s.cleanup === 'function') s.cleanup(); }),
  };
}

// v1.2-w6: the look reaches the frame only as CSS variables, and only when the owner chose something.
import { describe, expect, it, vi } from 'vitest';
import { followFrameMode, frameStyle } from './theme';

describe('frameStyle', () => {
  it('sets no colour without a brand colour', () => {
    expect(frameStyle({ color: null, onColor: null, bubble: 'round' })).toEqual({ '--wc-bubble': 'calc(var(--radius) * 1.8)' });
  });

  it('sets the brand colour, its text colour and its hover, and the bubble shape', () => {
    expect(frameStyle({ color: '#ffcc00', onColor: '#000000', bubble: 'soft' })).toEqual({
      '--wc-bubble': '0.625rem', '--primary': '#ffcc00', '--primary-foreground': '#000000', '--primary-hover': '#ffcc00',
    });
  });
});

describe('followFrameMode', () => {
  const setup = (matches: boolean) => {
    const listeners = new Set<() => void>();
    const query = { matches, addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) };
    const matchMedia = vi.fn(() => query);
    return { root: { dataset: {} } as unknown as HTMLElement, win: { matchMedia } as unknown as Window, query, listeners, matchMedia };
  };

  it('follows the visitor\'s system setting, and its changes, until cleaned up', () => {
    const { root, win, query, listeners, matchMedia } = setup(true);
    const stop = followFrameMode(root, win, 'auto');
    expect(matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)');
    expect(root.dataset.mode).toBe('dark');
    query.matches = false;
    listeners.forEach((fn) => fn());
    expect(root.dataset.mode).toBe('light');
    stop();
    expect(listeners.size).toBe(0);
  });

  it('stays light for a dark visitor unless the owner follows the system', () => {
    const { root, win, matchMedia } = setup(true);
    followFrameMode(root, win, 'light');
    expect(root.dataset.mode).toBe('light');
    expect(matchMedia).not.toHaveBeenCalled();
  });
});

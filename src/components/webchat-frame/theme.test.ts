// v1.2-w6: the look reaches the frame only as CSS variables, and only when the owner chose something.
import { describe, expect, it } from 'vitest';
import { frameStyle } from './theme';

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

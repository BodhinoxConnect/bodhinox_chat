import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SlideShow } from './slide-show';

const labels = { previous: 'Back', next: 'On', play: 'Play', pause: 'Pause', slides: ['Slide 1', 'Slide 2', 'Slide 3', 'Slide 4', 'Slide 5'] };
const draw = (rest: Partial<Parameters<typeof SlideShow>[0]> = {}) => renderToStaticMarkup(<SlideShow className="row" seconds={null} arrows={false} labels={labels} {...rest}><div>a</div></SlideShow>);

describe('the place among the slides', () => {
  it('is not said until the shop asks for it', () => {
    expect(draw()).not.toContain('aria-hidden');
    expect(draw({ total: 5 })).toBe(draw());
  });
  it('is a dot to press for each slide, the first one wider, or a number that is only to be seen', () => {
    const dots = draw({ mark: 'dots', total: 5 });
    expect(dots.split('rounded-full transition').length - 1).toBe(5);
    expect(dots.split('w-5').length - 1).toBe(1);
    expect(draw({ mark: 'count', total: 5 })).toContain('>1 / 5</p>');
    expect(draw({ mark: 'count', total: 2 })).toContain('<div aria-hidden="true"');
    expect(dots.match(/<button[^>]*aria-label="Slide \d"[^>]*size-11/g)).toHaveLength(5);
    expect(dots.match(/aria-label="Slide 1" aria-current="true"/g)).toHaveLength(1);
    expect(dots.match(/aria-current/g)).toHaveLength(1);
  });
});

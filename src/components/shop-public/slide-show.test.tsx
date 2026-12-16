import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SlideShow } from './slide-show';

const labels = { previous: 'Back', next: 'On', play: 'Play', pause: 'Pause' };
const draw = (rest: Partial<Parameters<typeof SlideShow>[0]> = {}) => renderToStaticMarkup(<SlideShow className="row" seconds={null} arrows={false} labels={labels} {...rest}><div>a</div></SlideShow>);

describe('the place among the slides', () => {
  it('is not said until the shop asks for it', () => {
    expect(draw()).not.toContain('aria-hidden');
    expect(draw({ total: 5 })).toBe(draw());
  });
  it('is a dot for each slide, the first one wider, or a number; both only to be seen', () => {
    const dots = draw({ mark: 'dots', total: 5 });
    expect(dots.split('rounded-full transition').length - 1).toBe(5);
    expect(dots.split('w-5').length - 1).toBe(1);
    expect(draw({ mark: 'count', total: 5 })).toContain('>1 / 5</p>');
    for (const mark of ['dots', 'count'] as const) expect(draw({ mark, total: 2 })).toContain('<div aria-hidden="true"');
  });
});

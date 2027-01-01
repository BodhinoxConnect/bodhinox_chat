import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FormCard, type ExtraContext } from './shop-sections-new';

vi.mock('@/components/web-forms/public-web-form', () => ({ PublicWebForm: ({ formKey }: { formKey: string }) => <form data-form={formKey} /> }));
vi.mock('next/font/local', () => ({ default: () => ({ className: '', variable: '' }) }));

const draw = (more: object) => renderToStaticMarkup(<FormCard id="f1"
  ctx={{ forms: { f1: { key: 'abcdefabcdef', name: 'Ask us' } }, t: (key: string) => key, ...more } as unknown as ExtraContext} />);

describe('a web form in a section', () => {
  it('has words in the shop\'s text color on everything it paints in the shop\'s surface color', () => {
    const rule = /^\.form \{([^}]*)\}/m.exec(readFileSync('src/components/shop-public/shop.module.css', 'utf8'))![1];
    for (const name of ['foreground', 'card-foreground', 'popover-foreground']) expect(rule).toContain(`--${name}: var(--shop-text);`);
    for (const name of ['background', 'card', 'popover']) expect(rule).toContain(`--${name}: var(--shop-surface);`);
    expect(rule, 'behind a button under the pointer').toMatch(/--muted: .*var\(--shop-surface\)/);
  });
  it('is the live form for a visitor', () => {
    expect(draw({})).toContain('data-form="abcdefabcdef"');
  });
  it('cannot send in the builder or a preview visit', () => {
    for (const more of [{ preview: true }, { previewVisit: true }, { previewVisit: true, forms: { f1: { key: 'abcdefabcdef', name: 'Ask us', url: 'https://app.example/f/abcdefabcdef' } } }]) {
      const html = draw(more);
      expect(html).toContain('Ask us');
      expect(html).not.toMatch(/<form|<a /);
    }
  });
});

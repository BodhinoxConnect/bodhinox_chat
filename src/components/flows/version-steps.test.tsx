// The version viewer's step list, in the member's language and with tags by name (never a raw id).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const TAG = '1a2b3c4d-0000-4000-8000-000000000001';
vi.mock('./forms/use-pickers', () => ({ useTagNames: () => new Map([[TAG, 'VIP']]) }));

import { VersionSteps } from './version-bar';

function render(locale: 'en' | 'es', tagId = TAG) {
  const messages = JSON.parse(readFileSync(join(process.cwd(), 'messages', `${locale}.json`), 'utf8'));
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <VersionSteps version={{ entry_node_id: 'tag_1', nodes: [{ node_key: 'tag_1', node_type: 'set_tag', config: { mode: 'add', tag_id: tagId } }] }} />
    </NextIntlClientProvider>,
  );
}

describe('VersionSteps', () => {
  it('names the tag, in the member\'s language', () => {
    expect(render('en')).toContain('Add tag VIP');
    expect(render('en')).toContain('Tag contact');
    expect(render('en')).not.toContain('set_tag');
    expect(render('es')).toContain('Agregar etiqueta VIP');
  });

  it('never shows the id of a tag it cannot name', () => {
    const html = render('en', '9f8e7d6c-0000-4000-8000-000000000002');
    expect(html).toContain('Add tag');
    expect(html).not.toContain('9f8e7d6c');
  });
});

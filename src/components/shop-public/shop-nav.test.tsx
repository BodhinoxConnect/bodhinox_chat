import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const at = vi.hoisted(() => ({ path: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => at.path }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
import Link, { ShopHostProvider, useLongPathname, useOnShopHost, useShopPath } from './shop-nav';
import { shopPathOf } from './live-beacon';

function Probe() {
  const shopPath = useShopPath();
  return <p>{`${useOnShopHost()} ${shopPath('/s/ayur/cart')}`}</p>;
}
const links = <><Link href="/s/ayur/p/x?v=1">own</Link><Link href="/s/other/p/x">other</Link><Probe /></>;

it('shortens links on the shop’s own address only (v1.4-f)', () => {
  expect(renderToStaticMarkup(<ShopHostProvider handle="ayur" custom>{links}</ShopHostProvider>))
    .toBe('<a href="/p/x?v=1">own</a><a href="/s/other/p/x">other</a><p>true /cart</p>');
  const long = '<a href="/s/ayur/p/x?v=1">own</a><a href="/s/other/p/x">other</a><p>false /s/ayur/cart</p>';
  expect(renderToStaticMarkup(<ShopHostProvider handle="ayur" custom={false}>{links}</ShopHostProvider>)).toBe(long);
  // The theme editor's preview has no provider.
  expect(renderToStaticMarkup(links)).toBe(long);
});

it('knows the open page on both addresses', () => {
  const Here = () => <>{useLongPathname()}</>;
  const here = (path: string, custom: boolean) => { at.path = path; return renderToStaticMarkup(<ShopHostProvider handle="ayur" custom={custom}><Here /></ShopHostProvider>); };
  expect([here('/', true), here('/p/x', true), here('/s/ayur', true), here('/s/ayur/p/x', false)]).toEqual(['/s/ayur', '/s/ayur/p/x', '/s/ayur', '/s/ayur/p/x']);
});

it('is the only file of the shop that uses next/link, so no link stays long on the shop’s own address', () => {
  const direct = readdirSync(__dirname).filter((f) => /\.tsx$/.test(f) && !/\.test\./.test(f) && /from ['"]next\/link['"]/.test(readFileSync(join(__dirname, f), 'utf8')));
  expect(direct).toEqual(['shop-nav.tsx']);
});

it('reports the same live-view path on both addresses', () => {
  expect([shopPathOf('/s/ayur/p/x', 'ayur'), shopPathOf('/s/ayur', 'ayur'), shopPathOf('/elsewhere', 'ayur')]).toEqual(['/p/x', '/', '/']);
  expect([shopPathOf('/p/x', 'ayur', true), shopPathOf('/', 'ayur', true), shopPathOf('/s/ayur/p/x', 'ayur', true)]).toEqual(['/p/x', '/', '/p/x']);
});

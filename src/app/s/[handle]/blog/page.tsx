// The shop's articles, the latest first: 12 a page with plain ?after= links, optionally one ?tag=. Only posts whose moment has come.

import type { Metadata, ResolvingMetadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { getLocale, getTranslations } from 'next-intl/server';
import { PostCards } from '@/components/shop-public/post-cards';
import { loadShopPosts, postTag } from '@/lib/commerce/public-posts';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import { listingMetadata } from '@/lib/commerce/shop-seo';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<{ after?: string; tag?: string }> };

export async function generateMetadata({ params, searchParams }: Props, parent: ResolvingMetadata): Promise<Metadata> {
  const { handle } = await params;
  const data = await loadShopPosts(handle);
  if (!data) return { robots: { index: false, follow: false } };
  const t = await getTranslations('ShopPublic');
  const path = `/s/${handle}/blog`;
  const meta = listingMetadata({ title: t('blog.title'), description: null, image: null },
    { handle, path, parent: await parent, name: data.shop.name, url: (await shopLinker(handle))(path) });
  // A tag's list is the same posts again.
  return postTag((await searchParams).tag) ? { ...meta, robots: { index: false, follow: true } } : meta;
}

export default async function ShopBlogPage({ params, searchParams }: Props) {
  const { handle } = await params;
  const query = await searchParams;
  const data = await loadShopPosts(handle, query);
  if (!data) return notFoundOrRedirect(handle, '/blog', query);
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const tag = postTag(query.tag);
  const base = `/s/${handle}/blog`;
  const next = new URLSearchParams();
  if (tag) next.set('tag', tag);
  if (data.next) next.set('after', data.next);
  const pill = 'inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-5 text-sm font-medium';
  return (
    <div className="flex flex-col gap-5">
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{t('blog.title')}</h1>
      {tag && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="break-words text-sm opacity-80">{t('blog.tagged', { tag })}</p>
          <Link href={base} className={pill}>{t('blog.all')}</Link>
        </div>
      )}
      {data.posts.length ? <PostCards handle={handle} posts={data.posts} locale={locale} timeZone={data.shop.timeZone} />
        : <p className="opacity-70">{t('blog.empty')}</p>}
      {data.next && <Link href={`${base}?${next.toString()}`} rel="next" className={`mx-auto ${pill}`}>{t('nextPage')}</Link>}
    </div>
  );
}

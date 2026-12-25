// One article: picture, title, date in the shop's zone, author, the marked text, the products it names and more posts.

import type { Metadata, ResolvingMetadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { getLocale, getTranslations } from 'next-intl/server';
import { PostCards, postDate } from '@/components/shop-public/post-cards';
import { cardLabels, ProductCard, ProductGrid } from '@/components/shop-public/product-card';
import { RichText } from '@/components/shop-public/rich-text';
import type { ShopT } from '@/components/shop-public/shop-link';
import { loadShopPost } from '@/lib/commerce/public-posts';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import { jsonLdScript, type AddressQuery } from '@/lib/commerce/shop-paths';
import { plainOfRich } from '@/lib/commerce/shop-rich-text';
import { absoluteUrl, clip, listingMetadata } from '@/lib/commerce/shop-seo';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string; slug: string }>; searchParams: Promise<AddressQuery> };

export async function generateMetadata({ params }: Props, parent: ResolvingMetadata): Promise<Metadata> {
  const { handle, slug } = await params;
  const page = await loadShopPost(handle, slug);
  if (!page) return { robots: { index: false, follow: false } };
  const { post, shop } = page;
  const path = `/s/${handle}/blog/${slug}`;
  return listingMetadata(
    { title: post.seoTitle ?? post.title, description: post.seoDescription ?? post.excerpt ?? clip(plainOfRich(post.body), 160) ?? null, image: post.imageRef },
    { handle, path, parent: await parent, name: shop.name, url: (await shopLinker(handle))(path) });
}

export default async function ShopPostPage({ params, searchParams }: Props) {
  const { handle, slug } = await params;
  const page = await loadShopPost(handle, slug);
  if (!page) return notFoundOrRedirect(handle, `/blog/${slug}`, await searchParams);
  const { shop, post, products, more } = page;
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const base = `/s/${handle}`;
  const ld = {
    '@context': 'https://schema.org', '@type': 'Article', headline: post.title, datePublished: post.publishedAt, dateModified: post.updatedAt,
    mainEntityOfPage: (await shopLinker(handle))(`${base}/blog/${slug}`),
    publisher: { '@type': 'Organization', name: shop.name },
    ...(post.author && { author: { '@type': 'Person', name: post.author } }),
    ...(post.image && { image: absoluteUrl(post.image) }),
  };
  return (
    <div className="flex flex-col gap-10">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(ld) }} />
      <article className="mx-auto flex w-full max-w-2xl flex-col gap-4 break-words">
        <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
          <Link href={`${base}/blog`} className="inline-flex min-h-11 items-center hover:underline">{t('blog.title')}</Link>
        </nav>
        <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{post.title}</h1>
        <p className="flex flex-wrap gap-x-3 text-sm opacity-70">
          <time dateTime={post.publishedAt}>{postDate(post.publishedAt, locale, shop.timeZone)}</time>
          {post.author && <span>{t('blog.by', { author: post.author })}</span>}
        </p>
        {post.image && (
          // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
          <img src={post.image} srcSet={imageSrcSet(post.image)} sizes="(min-width: 768px) 672px, 100vw" alt={post.imageAlt ?? ''}
            className="w-full rounded-[var(--shop-button-radius)]" />
        )}
        <RichText text={post.body} base={base} />
        {post.tags.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {post.tags.map((tag) => (
              <li key={tag}>
                <Link href={`${base}/blog?tag=${encodeURIComponent(tag)}`}
                  className="inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm">{tag}</Link>
              </li>
            ))}
          </ul>
        )}
      </article>
      {products.length > 0 && (
        <section aria-labelledby="post-products" className="flex flex-col gap-4">
          <h2 id="post-products" className={`text-xl font-semibold ${css.heading}`}>{t('blog.products')}</h2>
          <ProductGrid columns={shop.theme.layout.columns} look={shop.theme.layout.look}>
            {products.map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={shop.currency} layout={shop.theme.layout} locale={locale}
              labels={cardLabels(t as unknown as ShopT)} />)}
          </ProductGrid>
        </section>
      )}
      {more.length > 0 && (
        <section aria-labelledby="post-more" className="flex flex-col gap-4">
          <h2 id="post-more" className={`text-xl font-semibold ${css.heading}`}>{t('blog.more')}</h2>
          <PostCards handle={handle} posts={more} locale={locale} timeZone={shop.timeZone} />
        </section>
      )}
    </div>
  );
}

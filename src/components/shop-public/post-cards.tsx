// Articles as cards: picture, title, date in the shop's zone and the short text. Used by the blog's list and under a post.

import Link from '@/components/shop-public/shop-nav';
import type { PublicPostCard } from '@/lib/commerce/public-posts';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import css from './shop.module.css';

export const postDate = (iso: string, locale: string, timeZone: string): string => new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone }).format(new Date(iso));

export function PostCards({ handle, posts, locale, timeZone }: { handle: string; posts: PublicPostCard[]; locale: string; timeZone: string }) {
  return (
    <ul className="grid grid-cols-1 gap-x-4 gap-y-8 @xl:grid-cols-2 @3xl:grid-cols-3">
      {posts.map((post) => (
        <li key={post.slug} className="min-w-0">
          <Link href={`/s/${handle}/blog/${post.slug}`} className="group flex flex-col gap-2 break-words">
            {post.image && (
              // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
              <img src={post.image} srcSet={imageSrcSet(post.image)} sizes="(min-width: 768px) 33vw, 100vw" alt={post.imageAlt ?? ''} loading="lazy"
                className="aspect-[3/2] w-full rounded-[var(--shop-button-radius)] object-cover" />
            )}
            <h3 className={`text-lg font-semibold group-hover:underline ${css.heading}`}>{post.title}</h3>
            <time dateTime={post.publishedAt} className="text-xs opacity-70">{postDate(post.publishedAt, locale, timeZone)}</time>
            {post.excerpt && <p className="line-clamp-3 text-sm opacity-80">{post.excerpt}</p>}
          </Link>
        </li>
      ))}
    </ul>
  );
}

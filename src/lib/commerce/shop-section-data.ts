/**
 * What the web form and article sections read besides their own settings: the workspace's live web forms and the shop's published articles.
 * Read only for visible sections that ask, inside the shop's tenant transaction. The pure helpers are for the browser too.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { webFormsEnabled } from '@/lib/web-forms/config';
import type { FieldValues, ShopSection } from './shop-sections';

/** A live form: what is needed to draw it, and nothing more. */
export interface SectionForm { key: string; name: string }
export interface SectionPost { slug: string; title: string; excerpt: string | null; image: string | null; imageAlt: string | null; publishedAt: string }

type Sections = readonly Pick<ShopSection, 'type' | 'settings' | 'items'>[];

/** The forms that sections and blocks of a form name, by id. */
export const formIds = (sections: Sections): string[] => [...new Set(sections.flatMap((s) => (
  s.type === 'form' ? [s.settings.form] : s.type === 'blocks' ? s.items.filter((item) => item.kind === 'form').map((item) => item.form) : []
)).filter((id): id is string => typeof id === 'string'))];

const tagOf = ({ tag }: FieldValues): string => (typeof tag === 'string' ? tag.trim().toLowerCase() : '');
const limitOf = ({ postCount }: FieldValues): number => (typeof postCount === 'number' && Number.isInteger(postCount) ? Math.min(Math.max(postCount, 1), 12) : 3);
/** What has to be read for a section of articles: those with the same key show the same ones. */
export const postsKey = (values: FieldValues): string => `${limitOf(values)} ${tagOf(values)}`;

/** The live forms of this workspace among those named. None while web forms are switched off. */
export async function loadSectionForms(tx: TenantTransaction, accountId: string, sections: Sections): Promise<Record<string, SectionForm>> {
  const ids = webFormsEnabled() ? formIds(sections) : [];
  if (!ids.length) return {};
  const rows = await tx.$queryRaw<{ id: string; public_key: string; name: string }[]>`SELECT id::text AS id, public_key, name FROM web_forms
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND status='live'`;
  return Object.fromEntries(rows.map((r) => [r.id, { key: r.public_key, name: r.name }]));
}

/** Every live form, for the builder's picker and its preview. */
export async function loadFormChoices(tx: TenantTransaction, accountId: string): Promise<Record<string, SectionForm>> {
  if (!webFormsEnabled()) return {};
  const rows = await tx.$queryRaw<{ id: string; public_key: string; name: string }[]>`SELECT id::text AS id, public_key, name FROM web_forms
    WHERE account_id=${accountId}::uuid AND status='live' ORDER BY name, id LIMIT 100`;
  return Object.fromEntries(rows.map((r) => [r.id, { key: r.public_key, name: r.name }]));
}

/** The newest published articles for each section of articles, read once for each tag and number. */
export async function loadSectionPosts(tx: TenantTransaction, accountId: string, sections: Sections): Promise<Record<string, SectionPost[]>> {
  const out: Record<string, SectionPost[]> = {};
  for (const { type, settings } of sections) {
    if (type !== 'blog_posts') continue;
    const key = postsKey(settings);
    if (out[key]) continue;
    const tag = tagOf(settings) || null;
    const rows = await tx.$queryRaw<{ slug: string; title: string; excerpt: string | null; image: string | null; image_alt: string | null; published_at: Date }[]>`
      SELECT slug, title, excerpt, image, image_alt, published_at FROM shop_posts
      WHERE account_id=${accountId}::uuid AND published_at <= now()
        AND (${tag}::text IS NULL OR EXISTS (SELECT 1 FROM unnest(tags) AS t WHERE lower(t) = ${tag}::text))
      ORDER BY published_at DESC, id LIMIT ${limitOf(settings)}`;
    out[key] = rows.map((r) => ({ slug: r.slug, title: r.title, excerpt: r.excerpt, image: r.image, imageAlt: r.image_alt, publishedAt: r.published_at.toISOString() }));
  }
  return out;
}

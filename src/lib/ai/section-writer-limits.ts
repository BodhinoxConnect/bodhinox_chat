// Client-safe constants of the AI section writer (section-writer.ts pulls in the server-only generators).
import type { ShopSectionType } from '@/lib/commerce/shop-sections'

export const SECTION_IDEA_LIMITS = { min: 3, max: 400 } as const

/** Sections the writer may build. Customers' words, the shop's own numbers and brand logos are never made up, so those are not here. */
export const BUILT_SECTIONS: readonly ShopSectionType[] = [
  'blocks', 'banner', 'image_text', 'text', 'columns', 'steps', 'faq', 'trust_badges', 'marquee', 'whatsapp', 'offer', 'signup', 'contact', 'announcement',
  'categories', 'featured_collection', 'product_grid', 'best_sellers',
]
/** Sections whose words it may change: the same, and those whose other parts stay the owner's. */
export const REWRITTEN_SECTIONS: readonly ShopSectionType[] = [...BUILT_SECTIONS, 'slideshow', 'collage', 'video', 'gallery', 'lookbook', 'before_after', 'collection_list', 'featured_product', 'recently_viewed']

/** The picture at the head of a category's or collection's page, unless the owner drew that head with sections. */
import { loadShopPageSections } from '@/lib/commerce/public-shop';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { showsAt } from '@/lib/commerce/shop-sections';

/** Whether the page's design has sections over the list that show now. */
export async function hasSectionsAbove(handle: string, design: string | null): Promise<boolean> {
  const loaded = await loadShopPageSections(handle, 'catalogue', design);
  const now = Date.now();
  return !!loaded?.sections.some((s) => !s.hidden && s.above && showsAt(s, now));
}

export function ListPicture({ src }: { src: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
    <img src={src} srcSet={imageSrcSet(src)} sizes="(min-width: 896px) 896px, 100vw" alt="" className="aspect-[3/1] w-full rounded-[var(--shop-radius)] object-cover" />
  );
}

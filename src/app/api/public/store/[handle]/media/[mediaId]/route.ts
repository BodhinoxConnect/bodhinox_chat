// GET /api/public/store/<handle>/media/<mediaId>[?w=320|640|1080]  an image of the shop from
// the media library: logo, banner, a section's image or the About page image.
// Only an id the published theme or published content names is served (never
// the draft's), so no other library file becomes public. A visitor with a
// preview link also gets what the draft of that link names. The link page's own
// picture is served while that page is public, also when it stands without a shop,
// and so are the pictures and videos of its gallery (backlog 302). Only a video answers
// byte ranges: 206, 416 past the end, the whole file without a range. The theme's own
// font (backlog 297, PAGE_DESIGN_ENABLED) is answered as font/woff2 and nothing else.

import { isUuid } from '@/lib/commerce/store-settings';
import { isShopHandleFormat, withShownShop } from '@/lib/commerce/public-shop';
import { readThemeSettings } from '@/lib/commerce/shop-templates';
import { catalogueMediaIds } from '@/lib/commerce/catalogue/listing-art';
import { linkPageFile, withStandaloneLinkPage } from '@/lib/commerce/link-page';
import { pageDesignEnabled } from '@/lib/commerce/page-design-config';
import type { TenantTransaction } from '@/lib/db/tenant';
import { postMediaIds } from '@/lib/commerce/public-posts';
import { previewIn } from '@/lib/commerce/shop-preview-visit';
import { contentMediaIds, contentOf, readShopContent } from '@/lib/commerce/shop-sections';
import { readImageWidth } from '@/lib/commerce/shop-images';
import { streamShopFont, streamShopMedia, streamShopVideo } from '../../../_lib/media';
import { burstAllowed, notFound, publicError, tooMany } from '../../../../shop/_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ handle: string; mediaId: string }> };

export async function GET(request: Request, { params }: Params) {
  if (!(await burstAllowed('image', request))) return tooMany();
  try {
    const { handle, mediaId } = await params;
    if (!isShopHandleFormat(handle) || !isUuid(mediaId)) return notFound();
    let found = await withShownShop(handle, async (tx, account, preview) => {
      const [row] = await tx.$queryRaw<{ theme: unknown; document: unknown }[]>`SELECT theme, document FROM shop_storefronts
        WHERE account_id=${account}::uuid`;
      const id = mediaId.toLowerCase(), draft = previewIn(tx);
      if (contentMediaIds(readThemeSettings(row?.theme), readShopContent(row?.document)).includes(id)) return { account, preview };
      return draft && contentMediaIds(draft.theme, contentOf(draft)).includes(id) ? { account, preview } : null;
      // The logo and banner also show on the lock screen of a password or coming-soon shop.
    }, 'none');
    // The picture of an article, a category or a collection is only for a visitor the shop lets in.
    found ??= await withShownShop(handle, async (tx, account, preview) =>
      ((await postMediaIds(tx, account, mediaId)).length || (await catalogueMediaIds(tx, account, mediaId)).length ? { account, preview } : null));
    if (!found) {
      const file = await linkPageFile(handle, mediaId);
      if (file?.video) return (await burstAllowed('video', request)) ? await streamShopVideo(file.account, mediaId.toLowerCase(), request.headers.get('range')) : tooMany();
      if (file) found = { account: file.account, preview: false };
    }
    if (!found && pageDesignEnabled()) {
      // Backlog 297: the shop's own font, only while the theme draws with it.
      const id = `media:${mediaId.toLowerCase()}`;
      const named = async (tx: TenantTransaction, account: string, preview = false) => {
        const [row] = previewIn(tx) ? [] : await tx.$queryRaw<{ theme: unknown }[]>`SELECT theme FROM shop_storefronts WHERE account_id=${account}::uuid`;
        const { ownFont } = previewIn(tx)?.theme ?? readThemeSettings(row?.theme);
        return ownFont?.file === id && ownFont.use.length ? { account, preview } : null;
      };
      const font = await withShownShop(handle, named) ?? await withStandaloneLinkPage(handle, (tx, account) => named(tx, account));
      if (font) return await streamShopFont(font.account, mediaId.toLowerCase(), !font.preview);
    }
    if (!found) return notFound();
    return streamShopMedia(found.account, null, mediaId.toLowerCase(), readImageWidth(new URL(request.url).searchParams.get('w')), !found.preview);
  } catch (error) {
    return publicError(error, 'store:media');
  }
}

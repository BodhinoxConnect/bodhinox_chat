// v1.4-g: the tab of an order link without the Bodhinox name, when the shop hides it. It stands below src/app/shop/layout.tsx
// because only this segment knows the token. The title stays generic: WhatsApp shows it in the link preview.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { getTranslations } from 'next-intl/server';
import { requestIpKey } from '@/lib/auth/request-ip';
import { brandingForOrderToken } from '@/lib/commerce/shop-branding';
import { shopWhiteLabelEnabled } from '@/lib/commerce/shop-branding-config';
import { STORE_PAGE_BURST } from '@/lib/commerce/shop-host-proxy';
import { checkLocalRateLimit } from '@/lib/rate-limit';

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  if (!shopWhiteLabelEnabled()) return {};
  // Anyone can open this address with any token, so the lookup is limited per client. Over the limit the page still opens, as before v1.4-g.
  if (!checkLocalRateLimit(`shop:branding:${requestIpKey(await headers())}`, STORE_PAGE_BURST).success) return {};
  const branding = await brandingForOrderToken((await params).token);
  if (!branding.unbranded) return {};
  const t = await getTranslations('Storefront');
  // description: the root one names the app.
  return { title: { absolute: t('metaTitle') }, description: null, icons: { icon: branding.iconUrl! } };
}

export default function ShopTokenLayout({ children }: { children: ReactNode }) {
  return children;
}

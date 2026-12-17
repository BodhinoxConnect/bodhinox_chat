// v1.4-g: the tab of an order link without the Bodhinox name, when the shop hides it. It stands below src/app/shop/layout.tsx
// because only this segment knows the token. The title stays generic: WhatsApp shows it in the link preview.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getTranslations } from 'next-intl/server';
import { brandingForOrderToken } from '@/lib/commerce/shop-branding';

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const branding = await brandingForOrderToken((await params).token);
  if (!branding.unbranded) return {};
  const t = await getTranslations('Storefront');
  // description: the root one names the app.
  return { title: { absolute: t('metaTitle') }, description: null, icons: { icon: branding.iconUrl! } };
}

export default function ShopTokenLayout({ children }: { children: ReactNode }) {
  return children;
}

/**
 * The lock screen of a shop that is not open: "coming soon" (the shop's name or logo and an optional
 * message from the owner) or a password form. Shown by the shop layout in place of every page, so a
 * locked shop reveals nothing but its name, logo, message and what the owner wrote for this screen.
 */
import { getTranslations } from 'next-intl/server';
import type { PublicShop } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { screenWords } from './screen-words';
import { ShopLockView } from './shop-lock-view';
import { ShopPasswordForm } from './shop-password-form';

export async function ShopLock({ shop, mode, message }: { shop: PublicShop; mode: 'password' | 'coming_soon'; message: string | null }) {
  const t = await getTranslations('ShopPublic.lock');
  // The owner's own heading, words, picture and button come first, then their message for "coming soon", then the usual words.
  const own = screenWords(shop.modules, 'lock_screen', (ref) => themeImageUrl(shop.handle, ref));
  const soon = mode === 'coming_soon';
  return (
    <ShopLockView theme={shop.theme} name={shop.name} logoUrl={shop.logoUrl} own={own} lines={soon}
      heading={soon ? t('comingSoonTitle') : t('passwordTitle')} text={soon ? message ?? t('comingSoonDefault') : t('passwordHelp')}>
      {!soon && <ShopPasswordForm handle={shop.handle} />}
    </ShopLockView>
  );
}

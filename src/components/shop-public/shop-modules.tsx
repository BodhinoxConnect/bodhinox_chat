/**
 * The shop's modules (store builder): parts that are not a section of the
 * home page, each switched on or off by the owner. This file reads their
 * settings and hands plain texts, addresses and numbers to the small client
 * parts that need a browser. Shared by the server-rendered shop and the
 * builder's preview; in the preview a window is drawn inside the frame, and
 * only when `openModule` names it.
 */
import { MessageCircle } from 'lucide-react';
import { moduleOf, type FieldValues, type ShopModuleId, type ShopModules, type TrustIcon } from '@/lib/commerce/shop-sections';
import { BackToTop } from './back-to-top';
import { popupRules } from './popup-rules';
import { num, str } from './section-kit';
import { AgeCheck, SizeGuide, WelcomePopup, type SizeGuideContent } from './shop-popups';
import type { ShopT } from './shop-link';
import { SideCart } from './side-cart';
import { TabBar } from './tab-bar';
import { TRUST_ICON } from './trust-icons';
import css from './shop.module.css';

interface ModuleProps {
  modules: ShopModules | undefined;
  handle: string;
  t: ShopT;
  preview: boolean;
}
type ImageOf = (ref: string | null) => string | null;

/** The rotating lines above the header, or null when the module is off or has nothing to say. */
export function promoLines({ modules, t, preview }: Omit<ModuleProps, 'handle'>): Array<{ index: number; text: string; link: string | null }> | null {
  const promo = moduleOf(modules, 'promo_bar');
  if (!promo.on) return null;
  const lines = promo.items.flatMap((item, index) => {
    const text = str(item, 'text') ?? (preview ? t('sample.text') : null);
    return text ? [{ index, text, link: str(item, 'link') }] : [];
  });
  return lines.length ? lines : null;
}

/** Chat button, back to top and the phone tab bar: one strip at the bottom edge, so they never cover each other. */
export function ModuleFloats({ modules, handle, whatsappPhone, t, preview }: ModuleProps & { whatsappPhone: string | null }) {
  const chat = moduleOf(modules, 'chat_button');
  const showChat = chat.on && !!whatsappPhone;
  const top = moduleOf(modules, 'back_to_top').on;
  const tabs = moduleOf(modules, 'tab_bar').on;
  if (!showChat && !top && !tabs) return null;
  const side = chat.settings.side === 'left' ? 'left' : 'right';
  const label = str(chat.settings, 'buttonLabel') ?? t('chatOnWhatsApp');
  const message = str(chat.settings, 'message');
  return (
    <>
      {/* The footer's last line stays readable above the tab bar. */}
      {tabs && <div aria-hidden className="h-[calc(3.5rem+env(safe-area-inset-bottom))] @3xl:hidden" />}
      <div className={css.floats} data-in-frame={preview || undefined} data-tabs={tabs || undefined}>
        {tabs && <TabBar handle={handle} preview={preview} items={moduleOf(modules, 'tab_bar').items} whatsappPhone={whatsappPhone} />}
        {top && <BackToTop label={t('backToTop')} side={showChat && side === 'right' ? 'left' : 'right'} preview={preview} />}
        {showChat && (
          <a href={`https://wa.me/${whatsappPhone}${message ? `?text=${encodeURIComponent(message)}` : ''}`} target="_blank" rel="noopener noreferrer" data-module="chat_button"
            className={`${css.lifted} ${side === 'left' ? 'left-4' : 'right-4'} flex h-12 items-center gap-2 rounded-full bg-[#25d366] px-4 text-sm font-semibold text-black shadow-lg`}
            aria-label={label}>
            <MessageCircle className="size-5" aria-hidden />
            <span className="hidden @2xl:inline">{label}</span>
          </a>
        )}
      </div>
    </>
  );
}

const sizeGuideContent = (settings: FieldValues, image: ImageOf): SizeGuideContent => ({
  buttonLabel: str(settings, 'buttonLabel'), heading: str(settings, 'heading'), text: str(settings, 'text'), image: image(str(settings, 'image')),
});

/** The windows over the page: side cart, welcome popup and age check on the shop; in the preview whichever one the builder has open. */
export function ModuleWindows({ modules, handle, image, t, preview, openModule }: ModuleProps & { image: ImageOf; openModule: ShopModuleId | null }) {
  const welcome = moduleOf(modules, 'welcome_popup');
  const age = moduleOf(modules, 'age_check');
  const guide = moduleOf(modules, 'size_guide');
  const cart = moduleOf(modules, 'side_cart');
  const { settings } = welcome;
  const written = !!(str(settings, 'heading') || str(settings, 'text') || str(settings, 'code') || str(settings, 'image'));
  const guideContent = sizeGuideContent(guide.settings, image);
  return (
    <>
      {(preview ? openModule === 'side_cart' : cart.on) && <SideCart handle={handle} note={str(cart.settings, 'note')} preview={preview} />}
      {(preview ? openModule === 'welcome_popup' : welcome.on && written) && (
        <WelcomePopup handle={handle} preview={preview} content={{
          image: image(str(settings, 'image')), heading: str(settings, 'heading'), text: str(settings, 'text') ?? (preview && !written ? t('sample.text') : null),
          code: str(settings, 'code'), buttonLabel: str(settings, 'buttonLabel'), buttonLink: str(settings, 'buttonLink'), delay: num(settings, 'delay', 5),
          rules: popupRules(settings), side: settings.picturePlace === 'left' || settings.picturePlace === 'right' ? settings.picturePlace : undefined,
        }} />
      )}
      {(preview ? openModule === 'age_check' : age.on) && (
        <AgeCheck handle={handle} minAge={num(age.settings, 'minAge', 18)} heading={str(age.settings, 'heading')} text={str(age.settings, 'text')} preview={preview} />
      )}
      {preview && openModule === 'size_guide' && (
        <SizeGuide windowOnly handle={handle} content={{ ...guideContent, text: guideContent.text ?? (guideContent.image ? null : t('sample.text')) }} />
      )}
    </>
  );
}

/** Short promises under "Add to cart" (delivery, returns, payment), as the owner wrote them. */
export function BuyNotes({ modules, t, preview = false }: { modules: ShopModules | undefined; t: ShopT; preview?: boolean }) {
  const notes = moduleOf(modules, 'buy_notes');
  if (!notes.on) return null;
  const items = notes.items.flatMap((item, index) => {
    const text = str(item, 'text') ?? (preview ? t('sample.text') : null);
    return text ? [{ index, text, Icon: TRUST_ICON[item.icon as TrustIcon] ?? TRUST_ICON.truck }] : [];
  });
  if (!items.length) return null;
  return (
    <ul data-module="buy_notes" className="flex flex-col gap-2.5 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 text-sm ring-1 ring-black/5">
      {items.map(({ index, text, Icon }) => (
        <li key={index} data-item={index} className="flex items-center gap-3"><Icon className="size-5 shrink-0 text-[var(--shop-primary)]" aria-hidden /><span>{text}</span></li>
      ))}
    </ul>
  );
}

/** The product page's size guide, when it is on and says something. */
export function ProductSizeGuide({ modules, handle, image, preview = false }: { modules: ShopModules | undefined; handle: string; image: ImageOf; preview?: boolean }) {
  const guide = moduleOf(modules, 'size_guide');
  const content = sizeGuideContent(guide.settings, image);
  return guide.on && (preview || content.text || content.image) ? <SizeGuide handle={handle} content={content} preview={preview} /> : null;
}

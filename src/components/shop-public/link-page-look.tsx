/** Backlog 297: the looks of the link page's buttons, and the video behind the page. Both only while the loader gives them (PAGE_DESIGN_ENABLED). */
import type { CSSProperties, ReactNode } from 'react';
import type { LinkButtonLook } from '@/lib/commerce/link-page-limits';
import { buttonFit } from '@/lib/commerce/shop-design-css';
import { colorCssVars, contrastRatio, mixHex, paintedColors, readableOn, themeOn, type ResolvedShopTheme, type ShopColors } from '@/lib/commerce/shop-templates';
import { BackVideo } from './back-video';

const BUTTON = 'flex min-h-12 w-full items-center justify-center rounded-[var(--shop-button-radius)] px-4 py-3 text-sm font-semibold';
/** The words have the page's own text color wherever the button does not have the main color, so they can always be read. A shadow alone cannot be seen on a dark page, so that look has an edge too (linkEdge). */
export const LINK_BUTTON_CLASSES: Record<LinkButtonLook, string> = {
  filled: `${BUTTON} bg-[var(--shop-primary)] text-[var(--shop-on-primary)] hover:opacity-90`,
  soft: `${BUTTON} bg-[color-mix(in_srgb,var(--shop-primary)_12%,var(--shop-bg))] text-[var(--shop-text)] hover:bg-[color-mix(in_srgb,var(--shop-primary)_20%,var(--shop-bg))]`,
  shadow: `${BUTTON} border border-[var(--link-edge)] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-[0_4px_14px_rgb(0_0_0/0.18)] hover:shadow-[0_6px_20px_rgb(0_0_0/0.26)]`,
  hard: `${BUTTON} border-2 border-[var(--shop-text)] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-[4px_4px_0_var(--shop-text)] hover:shadow-[2px_2px_0_var(--shop-text)]`,
};

/** Dark before the video plays, and the lightest a white video is under the layer: words and buttons are chosen to be readable on both. */
const DARK = '#1c1c1c', SHADE = 0.65, LIGHTEST = '#595959';

const overVideo = (theme: ResolvedShopTheme) => paintedColors(theme.colors, [DARK, LIGHTEST], '#ffffff');
/** The edge of the Shadow look, at least 3:1 on the page whatever colors the owner chose, and on the button too where one color can do both. */
export function linkEdge(theme: ResolvedShopTheme, video: boolean): string {
  const on: ShopColors = video ? overVideo(theme) : theme.colors, pages = video ? [DARK, LIGHTEST] : [on.background];
  const seen = (backs: string[]) => [mixHex(on.background, on.text, 0.65), on.text, '#000000', '#ffffff'].find((edge) => backs.every((back) => contrastRatio(edge, back) >= 3));
  return seen([...pages, on.surface]) ?? seen(pages) ?? readableOn(on.background);
}
/** The theme for product cards over the video: the words on a see-through card are chosen for what is behind it there. */
export const videoTheme = (theme: ResolvedShopTheme): ResolvedShopTheme => themeOn(theme, overVideo(theme).background);

/** Without the video (a phone the owner did not allow it on, less motion, saved data) the page stays as it is here: dark, with white words. */
export function LinkPageVideo({ src, phones, theme, labels, children }: { src: string; phones: boolean; theme: ResolvedShopTheme; labels: { pause: string; play: string }; children: ReactNode }) {
  const on = overVideo(theme);
  const style = { ...colorCssVars(on), ...buttonFit(theme.design, on), background: DARK, color: '#ffffff' } as CSSProperties;
  return (
    <div style={style} className="relative isolate -mx-4 min-h-[80svh] px-4 pb-16 pt-4 @2xl:mx-0 @2xl:rounded-[var(--shop-radius)]">
      <BackVideo src={src} shade={{ background: `rgb(0 0 0 / ${SHADE})` }} phones={phones} slow={false} side="left" labels={labels} />
      {children}
    </div>
  );
}

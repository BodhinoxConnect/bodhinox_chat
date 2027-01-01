/**
 * Backlog 297: own font, button shadows, and the link page's button looks and video background. Exactly 'true', read at run time on web.
 * Off: none of it is offered, saved on the link page, drawn or served. A theme keeps what was saved. Client-safe: no server imports.
 */
import { withDesign } from './shop-design';
import type { ShopThemeSettings } from './shop-templates';

export const pageDesignEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.PAGE_DESIGN_ENABLED === 'true';

/** The theme as it is drawn while the switch is off. The builder asks the server's answer (ThemeEditorView.pageDesign), not the environment. */
export function withoutPageDesign({ ownFont, design, ...theme }: ShopThemeSettings): ShopThemeSettings {
  void ownFont;
  const plain = withDesign(withDesign(design, 'main', { shadow: undefined }), 'second', { shadow: undefined });
  return { ...theme, ...(plain && { design: plain }) };
}

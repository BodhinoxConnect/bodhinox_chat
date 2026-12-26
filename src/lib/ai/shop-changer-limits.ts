// Client-safe constants and shapes of "change my shop with plain words" (shop-changer.ts pulls in the server-only generators).
import type { ShopSection, ShopSectionType } from '@/lib/commerce/shop-sections'
import type { ShopColors, ShopThemeSettings } from '@/lib/commerce/shop-templates'

/** The most operations one answer may hold; the request's own length is the section writer's (SECTION_IDEA_LIMITS). */
export const MAX_SHOP_CHANGES = 12

/** One line of the list the owner reads before keeping the proposal. */
export type ShopChange =
  | { op: 'edit' | 'add' | 'remove' | 'move' | 'hide' | 'show'; type: ShopSectionType; /** The owner's own name for the section. */ name?: string; /** Field keys an edit changed. */ fields?: string[] }
  | { op: 'color'; name: keyof ShopColors }
  | { op: 'look'; name: string }

/** The theme's simple values: all of the theme that the request reads or changes. */
export type ThemeChoices = Pick<ShopThemeSettings, 'colors' | 'layout' | 'style'>

/** What comes back: the open page's sections and theme values as they would be. Nothing is saved. Added sections have ids "new1", "new2"... */
export interface ShopProposal { sections: ShopSection[]; theme: ThemeChoices; changes: ShopChange[] }

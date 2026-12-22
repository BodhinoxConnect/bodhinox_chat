import {
  AlignLeft, AppWindow, ArrowUpToLine, BadgeCheck, BadgePercent, Banknote, BellRing, Blocks, Clock, Copyright, CreditCard, Heading, Minus, MousePointerClick, Columns3, Contact, GalleryHorizontalEnd, GalleryThumbnails, Gift, Grid2x2, Group, Headset, Heart, HelpCircle,
  History, Image as ImageIcon, Images, LayoutGrid, LayoutPanelLeft, LayoutTemplate, Leaf, List, ListOrdered, MapPin, Megaphone, MessageCircle, MessageSquareQuote, MessagesSquare, MoveHorizontal, Package, PackagePlus, PanelBottom, PanelRight, PanelsTopLeft, PanelTop,
  Quote, RotateCcw, Ruler, Search, Share2, ShieldCheck, ShoppingBag, SplitSquareHorizontal, SquareMinus, Star, Store, SwatchBook, ClipboardList, ListPlus, Newspaper, Tag, Tags, Target, Timer, TrendingUp, Truck, UserCheck, Video, Zap, ZoomIn,
  type LucideIcon,
  Lock, SearchX,
} from "lucide-react";
import type { BlockKind, ShopModuleId, ShopSectionType, TrustIcon } from "@/lib/commerce/shop-sections";

export const SECTION_ICON: Record<ShopSectionType, LucideIcon> = {
  announcement: Megaphone, banner: ImageIcon, slideshow: GalleryHorizontalEnd, categories: Tags, featured_collection: LayoutGrid, product_grid: Grid2x2,
  image_text: LayoutPanelLeft, testimonials: Star, faq: HelpCircle, video: Video, text: AlignLeft, whatsapp: MessageCircle, offer: Timer, trust_badges: ShieldCheck,
  logo_strip: BadgeCheck, gallery: Images, signup: BellRing, best_sellers: TrendingUp, recently_viewed: History, columns: Columns3, collage: LayoutTemplate,
  collection_list: GalleryThumbnails, featured_product: Package, stats: TrendingUp, marquee: MoveHorizontal, before_after: SplitSquareHorizontal, lookbook: Target,
  steps: ListOrdered, contact: Contact, quote: Quote, divider: SquareMinus, blocks: Blocks, shop_reviews: MessageSquareQuote,
  form: ClipboardList, blog_posts: Newspaper, quick_order: ListPlus, content_tabs: PanelsTopLeft, branches: Store,
};

export const BLOCK_ICON: Record<BlockKind, LucideIcon> = {
  heading: Heading, text: AlignLeft, image: ImageIcon, button: MousePointerClick, product: Package, video: Video, icon: BadgeCheck, chat: MessageCircle, line: Minus,
  list: List, fold: HelpCircle, quote: Quote, label: Tag, countdown: Timer, products: LayoutGrid, social: Share2, group: Group,
  pay: CreditCard, copyright: Copyright, details: Contact, hours: Clock, search: Search, tabs: PanelsTopLeft, reviews: MessageSquareQuote, popup: AppWindow, form: ClipboardList,
};

export const MODULE_ICON: Record<ShopModuleId, LucideIcon> = {
  chat_button: MessageCircle, tab_bar: PanelBottom, promo_bar: PanelTop, welcome_popup: Gift, buy_notes: ShoppingBag, size_guide: Ruler,
  share_buttons: Share2, back_to_top: ArrowUpToLine, age_check: UserCheck,
  pincode_check: MapPin, save_button: Heart, ask_button: MessagesSquare, stock_alert: BellRing, reviews: Star, bought_together: PackagePlus, side_cart: PanelRight, buy_now: Zap, photo_zoom: ZoomIn, color_circles: SwatchBook, offers: BadgePercent, cod: Banknote, missing_page: SearchX, lock_screen: Lock,
};

export const TRUST_ICON: Record<TrustIcon, LucideIcon> = {
  truck: Truck, shield: ShieldCheck, returns: RotateCcw, cash: Banknote, leaf: Leaf, star: Star, support: Headset, badge: BadgeCheck,
};

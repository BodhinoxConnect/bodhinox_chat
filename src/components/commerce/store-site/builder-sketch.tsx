/**
 * Small line drawings of sections and layouts for the builder's pickers, so a shop owner recognises a layout before adding
 * it. Each drawing is a list of boxes on a 120 by 72 sheet: x, y, width, height and what it stands for:
 * h heading, t text, p picture, b button, l outline, w light on a dark area, k dark area.
 */
import type { ShopSectionType } from "@/lib/commerce/shop-sections";

type Boxes = string;

const SECTIONS: Record<ShopSectionType, Boxes> = {
  blocks: "8 10 50 52 l,62 10 50 52 l,16 18 30 6 h,16 29 34 3 t,16 35 28 3 t,16 46 20 8 b,70 18 34 24 p,70 48 24 3 t",
  announcement: "0 28 120 16 b,34 34 52 4 w",
  banner: "8 8 104 56 p,18 30 44 7 h,18 41 32 3 t,18 49 22 8 b",
  slideshow: "8 8 104 50 p,18 28 40 6 h,18 38 28 3 t,52 62 4 3 h,58 62 4 3 t,64 62 4 3 t",
  categories: "10 12 30 4 h,10 24 22 22 p,36 24 22 22 p,62 24 22 22 p,88 24 22 22 p,12 50 18 3 t,38 50 18 3 t,64 50 18 3 t,90 50 18 3 t",
  featured_collection: "10 9 36 5 h,10 20 22 28 p,36 20 22 28 p,62 20 22 28 p,88 20 22 28 p,10 52 16 3 t,36 52 16 3 t,62 52 16 3 t,88 52 16 3 t",
  product_grid: "10 7 30 5 h,10 17 30 18 p,45 17 30 18 p,80 17 30 18 p,10 37 18 3 t,45 37 18 3 t,80 37 18 3 t,10 45 30 18 p,45 45 30 18 p,80 45 30 18 p",
  image_text: "8 10 50 52 p,66 20 40 6 h,66 31 44 3 t,66 37 40 3 t,66 43 42 3 t,66 51 22 7 b",
  testimonials: "10 14 46 44 l,64 14 46 44 l,16 21 22 4 h,16 30 34 3 t,16 36 30 3 t,16 48 16 3 t,70 21 22 4 h,70 30 34 3 t,70 36 30 3 t,70 48 16 3 t",
  faq: "10 9 34 5 h,10 22 100 10 l,10 36 100 10 l,10 50 100 10 l,15 26 50 3 t,15 40 42 3 t,15 54 46 3 t",
  video: "8 8 104 56 p,50 26 20 20 b,58 32 5 8 w",
  text: "30 16 60 6 h,18 30 84 3 t,18 37 80 3 t,18 44 84 3 t,18 51 52 3 t",
  whatsapp: "10 18 100 36 l,18 28 44 5 h,18 38 34 3 t,78 30 24 12 b",
  offer: "8 14 104 44 p,18 22 44 6 h,18 33 12 12 b,33 33 12 12 b,48 33 12 12 b,78 33 24 10 b",
  trust_badges: "14 24 14 14 p,42 24 14 14 p,70 24 14 14 p,98 24 14 14 p,10 43 22 3 t,38 43 22 3 t,66 43 22 3 t,94 43 18 3 t",
  logo_strip: "8 30 20 10 p,32 30 20 10 p,56 30 20 10 p,80 30 20 10 p,104 30 10 10 p",
  gallery: "8 10 32 24 p,44 10 32 24 p,80 10 32 24 p,8 38 32 24 p,44 38 32 24 p,80 38 32 24 p",
  signup: "28 14 64 6 h,34 25 52 3 t,20 38 54 13 l,78 38 22 13 b",
  best_sellers: "10 9 32 5 h,10 20 30 30 p,45 20 30 30 p,80 20 30 30 p,12 22 7 7 b,47 22 7 7 b,82 22 7 7 b,10 54 18 3 t,45 54 18 3 t,80 54 18 3 t",
  recently_viewed: "10 14 40 5 h,10 26 18 18 p,32 26 18 18 p,54 26 18 18 p,76 26 18 18 p,98 26 12 18 p,10 48 12 3 t,32 48 12 3 t,54 48 12 3 t,76 48 12 3 t",
  columns: "10 10 30 24 p,45 10 30 24 p,80 10 30 24 p,10 39 22 4 h,45 39 22 4 h,80 39 22 4 h,10 47 28 3 t,45 47 28 3 t,80 47 28 3 t,10 53 20 3 t,45 53 20 3 t,80 53 20 3 t",
  collage: "8 8 60 56 p,72 8 40 26 p,72 38 40 26 p",
  collection_list: "8 16 32 40 p,44 16 32 40 p,80 16 32 40 p,12 47 18 4 h,48 47 18 4 h,84 47 18 4 h",
  featured_product: "8 8 52 56 p,68 14 40 6 h,68 25 18 4 t,68 34 12 8 l,82 34 12 8 l,96 34 12 8 l,68 49 42 9 b",
  stats: "12 24 18 11 h,42 24 18 11 h,72 24 18 11 h,98 24 14 11 h,10 41 22 3 t,40 41 22 3 t,70 41 22 3 t,96 41 18 3 t",
  marquee: "0 24 120 24 l,4 33 24 6 h,34 34 4 4 b,44 33 28 6 h,78 34 4 4 b,88 33 28 6 h",
  before_after: "8 8 52 56 p,60 8 52 56 l,59 8 2 56 h,53 30 14 12 b",
  lookbook: "8 8 104 56 p,30 24 7 7 b,62 38 7 7 b,86 18 7 7 b,68 47 34 13 w",
  steps: "14 18 12 12 b,52 18 12 12 b,90 18 12 12 b,10 36 22 4 h,48 36 22 4 h,86 36 22 4 h,10 45 26 3 t,48 45 26 3 t,86 45 26 3 t",
  contact: "10 14 34 6 h,10 28 6 6 b,20 29 34 3 t,10 40 6 6 b,20 41 28 3 t,10 52 6 6 b,20 53 38 3 t,70 12 40 48 p",
  quote: "18 22 84 6 h,26 33 68 6 h,46 48 28 3 t",
  divider: "8 35 104 1 h",
  shop_reviews: "10 9 34 5 h,84 9 26 5 b,10 20 30 42 l,45 20 30 42 l,80 20 30 42 l,14 25 16 4 b,49 25 16 4 b,84 25 16 4 b,14 34 22 3 t,49 34 22 3 t,84 34 22 3 t,14 40 18 3 t,49 40 18 3 t,84 40 18 3 t,14 54 14 3 h,49 54 14 3 h,84 54 14 3 h",
  form: "30 7 60 5 h,28 16 64 50 l,34 22 52 9 l,34 35 52 9 l,34 50 52 10 b",
  blog_posts: "10 9 34 5 h,10 20 30 24 p,45 20 30 24 p,80 20 30 24 p,10 48 26 4 h,45 48 26 4 h,80 48 26 4 h,10 56 20 3 t,45 56 20 3 t,80 56 20 3 t",
  quick_order: "10 7 34 5 h,10 17 12 12 p,28 21 34 3 t,88 19 22 8 l,10 32 12 12 p,28 36 30 3 t,88 34 22 8 l,10 47 12 12 p,28 51 36 3 t,88 49 22 8 l,76 62 34 8 b",
  content_tabs: "10 12 22 4 h,36 12 22 3 t,62 12 22 3 t,10 19 24 2 k,10 28 46 34 p,62 30 40 5 h,62 40 48 3 t,62 46 44 3 t,62 53 22 7 b",
  branches: "10 9 34 5 h,10 20 30 42 l,45 20 30 42 l,80 20 30 42 l,15 26 18 4 h,50 26 18 4 h,85 26 18 4 h,15 36 20 3 t,50 36 20 3 t,85 36 20 3 t,15 43 16 3 t,50 43 16 3 t,85 43 16 3 t,15 52 14 3 h,50 52 14 3 h,85 52 14 3 h",
};

const LAYOUTS = {
  "header.centered": "8 22 10 2 h,8 26 10 2 h,48 20 24 8 h,94 21 6 6 t,104 21 6 6 t,0 34 120 1 t,30 41 14 3 t,50 41 18 3 t,74 41 14 3 t",
  "header.inline": "8 30 26 8 h,52 32 12 3 t,68 32 12 3 t,84 32 10 3 t,104 31 6 6 t,0 46 120 1 t",
  "header.minimal": "8 31 8 2 h,8 35 8 2 h,22 30 20 8 h,48 28 48 12 l,104 31 6 6 t",
  "header.band": "0 22 120 26 b,8 31 26 8 w,60 33 12 3 w,78 33 12 3 w,104 32 6 6 w",
  "footer.columns": "0 14 120 1 t,8 24 24 5 h,8 34 26 3 t,48 24 14 4 h,48 34 18 3 t,48 41 16 3 t,84 24 14 4 h,84 34 20 3 t,84 41 14 3 t",
  "footer.centered": "0 14 120 1 t,44 24 32 6 h,30 37 14 3 t,50 37 18 3 t,74 37 14 3 t,42 48 36 3 t",
  "footer.dark": "0 14 120 58 k,8 24 24 5 w,8 34 26 3 w,48 24 14 4 w,48 34 18 3 w,84 24 14 4 w,84 34 20 3 w",
  "card.plain": "34 6 52 42 p,34 53 32 4 h,34 61 18 3 t",
  "card.bordered": "32 4 56 64 l,36 8 48 38 p,36 50 30 4 h,36 58 18 3 t",
  "card.overlay": "32 6 56 60 p,32 44 56 22 k,38 49 30 4 w,38 57 18 3 w",
  "card.row": "12 20 96 32 l,16 24 26 24 p,50 28 40 4 h,50 37 22 3 t",
  "product.split": "8 8 50 56 p,66 12 40 6 h,66 24 20 4 t,66 34 42 3 t,66 40 38 3 t,66 50 42 9 b",
  "product.stacked": "16 4 88 34 p,16 43 44 6 h,16 53 60 3 t,80 46 24 9 b",
  "product.sticky": "8 4 50 30 p,8 38 50 30 p,66 4 44 46 l,70 10 30 5 h,70 20 18 4 t,70 36 36 9 b",
  "product.compact": "20 14 34 40 p,62 16 34 5 h,62 26 18 4 t,62 34 36 3 t,62 44 36 9 b",
  "categories.chips": "8 28 24 14 l,36 28 30 14 l,70 28 20 14 l,94 28 20 14 l,14 34 12 3 t,42 34 18 3 t,75 34 10 3 t,99 34 10 3 t",
  "categories.tiles": "8 14 32 34 p,44 14 32 34 p,80 14 32 34 p,12 52 20 4 h,48 52 20 4 h,84 52 20 4 h",
  "hero.split": "8 10 46 6 h,8 22 40 3 t,8 28 34 3 t,8 38 22 8 b,62 6 50 60 p",
  "hero.full": "0 0 120 72 p,30 26 60 7 h,38 38 44 3 t,48 47 24 9 b",
  "hero.band": "0 12 120 48 b,12 24 50 7 w,12 37 36 3 w,82 30 24 10 w",
} satisfies Record<string, Boxes>;

const LOOK: Record<string, string> = {
  h: "fill-foreground/70", t: "fill-foreground/25", p: "fill-foreground/12", b: "fill-primary/70", w: "fill-card", k: "fill-foreground/80",
  l: "fill-transparent stroke-foreground/25",
};

function Sketch({ boxes, className }: { boxes: Boxes; className?: string }) {
  return (
    <svg viewBox="0 0 120 72" aria-hidden className={className}>
      {boxes.split(",").map((box, i) => {
        const [x, y, w, h, look] = box.split(" ");
        return <rect key={i} x={x} y={y} width={w} height={h} rx={Math.min(2, Number(h) / 2)} className={LOOK[look]} />;
      })}
    </svg>
  );
}

export const SectionSketch = ({ type, className }: { type: ShopSectionType; className?: string }) => <Sketch boxes={SECTIONS[type]} className={className} />;

export type LayoutSketchId = keyof typeof LAYOUTS;
export const LayoutSketch = ({ id, className }: { id: LayoutSketchId; className?: string }) => <Sketch boxes={LAYOUTS[id]} className={className} />;

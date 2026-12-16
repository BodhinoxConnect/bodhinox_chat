/** Product cards as a section or a block lays them out: in a grid or a slider, with the theme's number of columns or its own. */
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { FieldValues } from '@/lib/commerce/shop-sections';
import { cardLabels, inSlider, ProductCard, ProductGrid } from './product-card';
import { str, type SectionContext } from './section-kit';
import { ShopSlider } from './shop-slider';

/**
 * The grid as one row to swipe on phones, like finer.module.css does it for other cards. It measures the whole shop: a narrow column on a
 * computer is no phone, and has no finger to swipe with. Photos that are swiped themselves stand still there, so the row can be moved.
 */
const PHONE_ROW = '@max-3xl/shop:[&>div]:-mx-4 @max-3xl/shop:[&>div]:flex @max-3xl/shop:[&>div]:snap-x @max-3xl/shop:[&>div]:snap-mandatory @max-3xl/shop:[&>div]:scroll-px-4 @max-3xl/shop:[&>div]:overflow-x-auto @max-3xl/shop:[&>div]:overscroll-x-contain @max-3xl/shop:[&>div]:px-4 @max-3xl/shop:[&>div]:[scrollbar-width:none] @max-3xl/shop:[&>div>*]:min-w-0 @max-3xl/shop:[&>div>*]:shrink-0 @max-3xl/shop:[&>div>*]:snap-start @max-3xl/shop:[&_.snap-x]:overflow-hidden! @max-3xl/shop:[&_.snap-x+p]:hidden @max-3xl/shop:[&_.snap-x~span[aria-hidden]]:hidden!';

export function ProductCards({ values, ctx, products, label }: { values: FieldValues; ctx: SectionContext; products: PublicProduct[]; label: string }) {
  const own = Number(str(values, 'columns'));
  const columns = own >= 2 && own <= 5 ? own as 2 | 3 | 4 | 5 : ctx.theme.layout.columns;
  const usual = ctx.theme.layout, layout = values.view === 'slider' ? inSlider(usual) : usual;
  const swiped = values.view === 'phoneSlider', phone = values.onPhones === 'one' && values.view !== 'slider' && !swiped ? 1 : undefined;
  const cards = products.map((p) => <ProductCard key={p.id} handle={ctx.handle} product={p} currency={ctx.currency} layout={layout} locale={ctx.locale} labels={cardLabels(ctx.t)} phone={phone} />);
  const grid = <ProductGrid columns={columns} look={usual.look} phone={phone}>{cards}</ProductGrid>;
  // Cards with their words beside the photo need most of the width.
  if (swiped) return <div className={`${PHONE_ROW} ${layout.card === 'row' ? '@max-3xl/shop:[&>div>*]:basis-[85%]' : '@max-3xl/shop:[&>div>*]:basis-[44%]'}`}>{grid}</div>;
  return values.view === 'slider'
    ? <ShopSlider columns={columns} label={label} labels={{ previous: ctx.t('slider.previous'), next: ctx.t('slider.next') }} gap={usual.look?.card?.across}>{cards}</ShopSlider>
    : grid;
}

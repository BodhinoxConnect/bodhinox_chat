/** Product cards as a section or a block lays them out: in a grid or a slider, with the theme's number of columns or its own. */
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { FieldValues } from '@/lib/commerce/shop-sections';
import { cardLabels, inSlider, ProductCard, ProductGrid } from './product-card';
import { str, type SectionContext } from './section-kit';
import { ShopSlider } from './shop-slider';

export function ProductCards({ values, ctx, products, label }: { values: FieldValues; ctx: SectionContext; products: PublicProduct[]; label: string }) {
  const own = Number(str(values, 'columns'));
  const columns = own >= 2 && own <= 5 ? own as 2 | 3 | 4 | 5 : ctx.theme.layout.columns;
  const usual = ctx.theme.layout, layout = values.view === 'slider' ? inSlider(usual) : usual;
  const phone = values.onPhones === 'one' && values.view !== 'slider' ? 1 : undefined;
  const cards = products.map((p) => <ProductCard key={p.id} handle={ctx.handle} product={p} currency={ctx.currency} layout={layout} locale={ctx.locale} labels={cardLabels(ctx.t)} phone={phone} />);
  return values.view === 'slider'
    ? <ShopSlider columns={columns} label={label} labels={{ previous: ctx.t('slider.previous'), next: ctx.t('slider.next') }} gap={usual.look?.card?.across}>{cards}</ShopSlider>
    : <ProductGrid columns={columns} look={usual.look} phone={phone}>{cards}</ProductGrid>;
}

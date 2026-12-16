/** Two parts of the product page: the offers that can count for a product, and whether it can be paid on delivery. Pure; the page reads what they say (shop-offers.ts). */
import { Banknote, Tag } from 'lucide-react';
import type { ShopCod, ShopOffer } from '@/lib/commerce/shop-offers';
import type { ShopModule } from '@/lib/commerce/shop-sections';
import { str } from './section-kit';
import type { ShopT } from './shop-link';

interface Told { t: ShopT; locale: string; money: (minor: number) => string }

/** "10%" or "₹100"; null for a rule that takes nothing off. */
const valueOf = (o: ShopOffer, { locale, money }: Told): string | null =>
  (o.percentBps ? new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(o.percentBps / 10_000) : o.amountMinor ? money(o.amountMinor) : null);

/** A rule in one sentence. */
function offerText(o: ShopOffer, told: Told): string | null {
  const { t, money } = told, over = o.minMinor > 0 ? 'Over' : '', min = money(o.minMinor), value = valueOf(o, told);
  switch (o.kind) {
    case 'free_shipping_over': return t(`offers.free${over}`, { min });
    case 'buy_x_get_y': return o.buyQty && o.getQty ? t(`offers.buy${o.some ? 'Some' : ''}${over}`, { buy: o.buyQty, get: o.getQty, min }) : null;
    case 'prepaid': return value && t(`offers.online${over}`, { value, min });
    default: return value && t(`offers.off${over}`, { value, min });
  }
}

const BOX = 'flex flex-col gap-2.5 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 text-sm ring-1 ring-black/5 [overflow-wrap:anywhere]';

export function ProductOffers({ module, offers, preview, ...told }: Told & { module: ShopModule; offers: readonly ShopOffer[]; preview: boolean }) {
  const { t } = told;
  const rules = offers.flatMap((o) => offerText(o, told) ?? []);
  const codes = module.items.flatMap((item, index) => { const code = str(item, 'code'); return code ? [{ index, code, text: str(item, 'text') }] : []; });
  if (!rules.length && !codes.length) return preview ? <p data-module="offers" className={BOX}>{t('sample.offers')}</p> : null;
  // Of these, an order gets the one that takes the most off, and of those for paying online too.
  const rivals = offers.filter((o) => o.kind === 'amount_off_over' || o.kind === 'percent_off_over' || o.kind === 'buy_x_get_y').length;
  return (
    <section data-module="offers" aria-labelledby="shop-offers" className={BOX}>
      <h2 id="shop-offers" className="font-semibold">{str(module.settings, 'heading') ?? t('offers.title')}</h2>
      {rules.length > 0 && <ul className="flex flex-col gap-2">
        {rules.map((text, i) => <li key={i} className="flex gap-2.5"><Tag className="mt-0.5 size-4 shrink-0 text-[var(--shop-primary)]" aria-hidden /><span className="min-w-0">{text}</span></li>)}
      </ul>}
      {/* Before the codes: those are typed at checkout, only the rules count by themselves. */}
      {rules.length > 0 && <p className="text-xs opacity-70">{t(rivals > 1 ? 'offers.best' : 'offers.byItself')}{offers.filter((o) => o.kind === 'prepaid').length > 1 && ` ${t('offers.bestOnline')}`}</p>}
      {codes.length > 0 && <ul className="flex flex-col gap-2">
        {codes.map(({ index, code, text }) => (
          <li key={`code-${index}`} data-item={index} className="flex gap-2.5">
            <Tag className="mt-0.5 size-4 shrink-0 text-[var(--shop-primary)]" aria-hidden />
            <span className="min-w-0">{t('offers.code')} <strong className="select-all rounded border border-dashed border-current px-1.5 py-0.5 font-semibold">{code}</strong>{text && <> <span data-field="text">{text}</span></>}</span>
          </li>
        ))}
      </ul>}
    </section>
  );
}

/** `offers`: those for paying online, which are said beside paying on delivery. */
export function CodLine({ cod, offers, taxIncluded, ...told }: Told & { cod: ShopCod; offers: readonly ShopOffer[]; taxIncluded: boolean }) {
  const { t, money } = told;
  const saves = cod.available ? offers.flatMap((o) => { const value = o.kind === 'prepaid' && valueOf(o, told); return value ? [t(o.minMinor > 0 ? 'cod.saveOver' : 'cod.save', { value, min: money(o.minMinor) })] : []; }) : [];
  return (
    <div data-module="cod" className="flex gap-2.5 text-sm">
      <Banknote className="mt-0.5 size-5 shrink-0 text-[var(--shop-primary)]" aria-hidden />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="font-medium">{t(cod.available ? 'pincode.codYes' : 'pincode.codNo')}</p>
        {cod.available && cod.feeMinor > 0 && <p>{t(taxIncluded ? 'cod.fee' : 'cod.feeTax', { amount: money(cod.feeMinor) })}</p>}
        {saves.map((text, i) => <p key={i}>{text}</p>)}
        {saves.length > 1 && <p className="text-xs opacity-70">{t('offers.bestOnline')}</p>}
        {cod.available && <p className="text-xs opacity-70">{t('cod.address')}</p>}
      </div>
    </div>
  );
}

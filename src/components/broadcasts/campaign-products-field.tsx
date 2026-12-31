'use client';

// The products of a product template (backlog 75), in the wizard's personalise step: one product, the one whose picture stands for
// the full catalogue, or titled sections. They come from the catalogue of the number the campaign is sent from, so that number is
// chosen here instead of on the last step. The server checks everything again (create-campaign, and before each batch).
import { Plus, ShoppingBag, Trash2, X } from 'lucide-react';
import { useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { ProductPicker } from '@/components/commerce/catalog/product-picker';
import { campaignSendFrom, NumberSelect } from '@/components/settings/numbers/number-select';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { templateOnNumber } from '@/components/templates/template-manager-helpers';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { fetchCampaignProducts } from '@/lib/broadcasts/campaign-client';
import { PRODUCT_TEMPLATE_LIMITS as LIMITS, campaignProductIds, productsFitKind, readCampaignProducts, type CampaignProducts, type ProductTemplateKind } from '@/lib/whatsapp/product-templates';

type Section = CampaignProducts['sections'][number];

export interface CampaignProductsFieldProps {
  kind: ProductTemplateKind;
  /** The WhatsApp account of the template: only its numbers can send it. */
  templateWaba?: string | null;
  /** May still miss a title or a product; campaignProductsReady says when it is complete. */
  products: CampaignProducts | undefined;
  onChange: (products: CampaignProducts | undefined) => void;
  /** Names seen in the picker, by catalogue id; a draft or duplicate brings only the ids. */
  names: Record<string, string>;
  /** Stays the same between renders: the picker loads again when it changes. */
  onNames: (names: Record<string, string>) => void;
  fromNumberId: string | null;
  /** The wizard clears the products with it: another number has another catalogue. */
  onFromNumberChange: (id: string | null) => void;
}

export const campaignProductsReady = (kind: ProductTemplateKind, products: CampaignProducts | undefined): boolean =>
  productsFitKind(kind, readCampaignProducts(products));

export function CampaignProductsField({ kind, templateWaba, products, onChange, names, onNames, fromNumberId: chosenNumberId, onFromNumberChange }: CampaignProductsFieldProps) {
  const t = useTranslations('Broadcasts.wizard.personalize.products');
  const tf = useTranslations('Commerce.catalog.flowStep');
  const tn = useTranslations('whatsappNumbers');
  const { numbers } = useWhatsAppNumbers();
  const { numbers: offered, from: fromNumberId, noDefault } = campaignSendFrom(numbers, numbers.filter((n) => templateOnNumber({ waba_id: templateWaba }, n.waba_id)), chosenNumberId);
  const defaultNumber = numbers.find((n) => n.is_default);
  const load = useCallback(async (filter: Parameters<typeof fetchCampaignProducts>[0]) => {
    const page = await fetchCampaignProducts(filter);
    onNames(Object.fromEntries(page.products.map((p) => [p.retailer_id, p.name])));
    return page;
  }, [onNames]);
  const several = kind === 'product_list';
  const sections: Section[] = products?.sections ?? [{ title: '', productRetailerIds: [] }];
  const total = campaignProductIds({ sections }).length;
  const setSections = (next: Section[]) => onChange({ sections: next });
  const patch = (index: number, change: Partial<Section>) => setSections(sections.map((s, i) => (i === index ? { ...s, ...change } : s)));

  const toggle = (index: number, id: string) => {
    const has = sections[index].productRetailerIds.includes(id);
    if (!several) return onChange(has ? undefined : { sections: [{ title: '', productRetailerIds: [id] }] });
    // A product is in the message once: choosing it here moves it from another section.
    setSections(sections.map((s, i) => {
      const rest = s.productRetailerIds.filter((x) => x !== id);
      return { ...s, productRetailerIds: i === index && !has ? [...rest, id] : rest };
    }));
  };

  const choice = (section: Section, index: number) => (
    <>
      {section.productRetailerIds.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {section.productRetailerIds.map((id) => (
            <li key={id} className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-lg bg-muted py-1 ps-2.5 pe-1 text-[13px] text-foreground">
              <span className="min-w-0 [overflow-wrap:anywhere]">{names[id] ?? id}</span>
              <Button type="button" variant="ghost" size="icon-xs" className="shrink-0 text-muted-foreground" aria-label={tf('removeProduct', { id: names[id] ?? id })}
                onClick={() => toggle(index, id)}>
                <X className="size-3.5" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ProductPicker key={fromNumberId ?? ''} load={load} whatsappConfigId={fromNumberId ?? undefined} selected={section.productRetailerIds} keyOf={(p) => p.retailer_id}
        disabled={several && total >= LIMITS.products} onToggle={(p) => toggle(index, p.retailer_id)} />
    </>
  );

  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      <div>
        <div className="flex items-center gap-2">
          <ShoppingBag className="h-4 w-4 text-primary" aria-hidden />
          <p className="text-sm font-medium text-foreground">{t(kind)}</p>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{t('hint')}</p>
      </div>
      {numbers.length > 1 && (
        <div>
          <label htmlFor="campaign-products-number" className="mb-1.5 block text-xs font-medium text-muted-foreground">{tn('picker.sendFrom')}</label>
          <NumberSelect
            id="campaign-products-number"
            numbers={offered}
            value={fromNumberId}
            onChange={onFromNumberChange}
            emptyLabel={noDefault ? null : defaultNumber ? tn('picker.defaultNumber', { name: numberLabel(defaultNumber, tn) }) : tn('picker.defaultNumberUnset')}
            className="h-9 w-full border-border bg-muted text-sm text-foreground"
          />
          <p className="mt-1.5 text-xs text-muted-foreground">{t('numberHint')}</p>
        </div>
      )}
      {!several ? choice(sections[0], 0) : (
        <>
          <p className="text-xs text-muted-foreground">{tf('listLimits', { products: LIMITS.products, sections: LIMITS.sections, count: total })}</p>
          {sections.map((section, index) => (
            <div key={index} className="space-y-3 border-t border-border pt-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-3">
                  <label htmlFor={`campaign-section-${index}`} className="text-xs font-medium text-muted-foreground">{tf('sectionTitle', { max: LIMITS.sectionTitle })}</label>
                  <span aria-hidden className="shrink-0 text-xs tabular-nums text-muted-foreground">{section.title.length} / {LIMITS.sectionTitle}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Input id={`campaign-section-${index}`} value={section.title} maxLength={LIMITS.sectionTitle} onChange={(e) => patch(index, { title: e.target.value })}
                    className="border-border bg-muted text-foreground" />
                  {sections.length > 1 && (
                    <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={tf('removeSection')} onClick={() => setSections(sections.filter((_, i) => i !== index))}>
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  )}
                </div>
              </div>
              {choice(section, index)}
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" disabled={sections.length >= LIMITS.sections} onClick={() => setSections([...sections, { title: '', productRetailerIds: [] }])}>
            <Plus className="size-4" aria-hidden />
            {tf('addSection')}
          </Button>
        </>
      )}
      {!campaignProductsReady(kind, products) && (
        <p className="text-xs text-amber-700 dark:text-amber-400">{t(several ? 'listRequired' : 'required')}</p>
      )}
    </div>
  );
}

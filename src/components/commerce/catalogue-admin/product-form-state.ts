// The product form's whole state in one place (batch 4): the product fields,
// photos, options, every variant row and the selling options. Pure functions:
// read a product into a form, validate it, and turn it into the one Save body.

import { productVideo } from "@/lib/commerce/catalogue/product-video";
import { optionsOf, type ProductOption } from "@/lib/commerce/catalogue/variant-matrix";
import type { ProductFormBody, ShopProduct, VariantRowBody } from "./catalogue-api";
import { searchListingPayload, searchListingValid, searchListingValues, type SearchListingValues } from "./search-listing-fields";
import { bpsToPercent, moneyInput, moneyText, percentToBps } from "./catalogue-format";
import { isoToZonedInput, zonedInputToIso } from "@/lib/time/workspace-time";

export type FormImage = ({ url: string } | { media_id: string }) & { display: string | null; alt?: string };
/** A photo's identity in the form (its library id or its link), which survives reordering. */
export const imageKey = (i: FormImage | { media_id: string | null; url: string | null }) => ("media_id" in i && i.media_id ? i.media_id : (i as { url: string }).url);

export interface VariantRow {
  /** Stable React key (the variant id, or a local one for a new row). */
  key: string;
  id: string | null;
  option_values: Record<string, string>;
  sku: string;
  price: string;
  compareAt: string;
  /** What one unit costs the seller (staff only). */
  cost: string;
  barcode: string;
  tax: string;
  hsn: string;
  weight: string;
  track: boolean;
  /** Units on hand as typed; `baseOnHand` is the count the form was read with. */
  stock: string;
  baseOnHand: number;
  reserved: number;
  /** The picture for this variant: imageKey() of one of the form's photos, or null. */
  image: string | null;
  preorder: boolean;
  shipDate: string;
  cap: string;
  /** Facts shown next to the row (read only). */
  ordered: boolean;
  waiting: number;
  metaLinked: boolean;
}

export interface PartRow { variantId: string; quantity: string; label: string }

export interface ProductFormState {
  name: string;
  description: string;
  category_id: string;
  disclosure: string;
  brand: string;
  product_type: string;
  tags: string;
  details: { label: string; value: string }[];
  follow_up_template: string;
  follow_up_template_language: string;
  follow_up_after_days: string;
  repurchase_after_days: string;
  cod_available: boolean;
  publishAt: string;
  hideAt: string;
  digital: boolean;
  digitalUrl: string;
  digitalMediaId: string | null;
  bundle: boolean;
  parts: PartRow[];
  images: FormImage[];
  options: ProductOption[];
  rows: VariantRow[];
  /** Search engine listing: web address, search title and description, share image. */
  listing: SearchListingValues;
  /** An mp4/webm file or a YouTube/Vimeo page. */
  video: string;
  /** Related products chosen by hand, in order. */
  related: Array<{ id: string; name: string }>;
  /** Backlog 304: lines under the name on the product page, and the words on its buy button. */
  highlights: string;
  buyButton: string;
}

let localKey = 0;
export const newRowKey = () => `new-${++localKey}`;

/** A fresh row for a new combination; copies the shared settings (price, tax, weight...) from `like`. */
export function freshRow(values: Record<string, string>, like?: VariantRow): VariantRow {
  return {
    key: newRowKey(), id: null, option_values: values, sku: "", price: like?.price ?? "", compareAt: like?.compareAt ?? "", cost: like?.cost ?? "", barcode: "",
    tax: like?.tax ?? "", hsn: like?.hsn ?? "", weight: like?.weight ?? "", track: like?.track ?? true, stock: "", baseOnHand: 0, reserved: 0,
    image: null, preorder: like?.preorder ?? false, shipDate: like?.shipDate ?? "", cap: like?.cap ?? "",
    ordered: false, waiting: 0, metaLinked: false,
  };
}

/** An ISO time as the value of a datetime-local input in the workspace time zone, and back (undefined: unreadable or in a DST gap). */
export const toLocalInput = (iso: string | null, timeZone: string): string => isoToZonedInput(iso, timeZone);
export const fromLocalInput = (value: string, timeZone: string): string | null | undefined => zonedInputToIso(value, timeZone);

type Variant = ShopProduct["variants"][number];

export function rowOf(v: Variant, currency: string | null, images: ShopProduct["images"]): VariantRow {
  const picked = v.image_id ? images.find((i) => i.id === v.image_id) : undefined;
  return {
    key: v.id, id: v.id, option_values: { ...v.option_values }, sku: v.sku, price: moneyText(v.price_minor, currency),
    compareAt: moneyText(v.compare_at_minor, currency), cost: moneyText(v.cost_minor ?? null, currency), barcode: v.barcode ?? "", tax: bpsToPercent(v.tax_rate_bps), hsn: v.hsn_code ?? "",
    weight: v.weight_grams?.toString() ?? "", track: v.track_inventory, stock: v.track_inventory ? String(v.on_hand) : "",
    baseOnHand: v.on_hand, reserved: v.reserved, image: picked ? (picked.media_id ?? picked.url) : null, preorder: v.preorder,
    shipDate: v.preorder_ship_date ?? "", cap: v.preorder_cap?.toString() ?? "", ordered: v.ordered, waiting: v.waiting, metaLinked: v.meta_linked,
  };
}

export function emptyForm(categoryId = ""): ProductFormState {
  return {
    name: "", description: "", category_id: categoryId, disclosure: "", brand: "", product_type: "", tags: "", details: [],
    follow_up_template: "", follow_up_template_language: "", follow_up_after_days: "", repurchase_after_days: "", cod_available: true,
    publishAt: "", hideAt: "", digital: false, digitalUrl: "", digitalMediaId: null, bundle: false, parts: [],
    images: [], options: [], rows: [freshRow({})],
    listing: { slug: "", seoTitle: "", seoDescription: "", seoImageId: "" },
    video: "", related: [], highlights: "", buyButton: "",
  };
}

export function formOf(p: ShopProduct, timeZone: string): ProductFormState {
  const active = p.variants.filter((v) => !v.archived);
  return {
    name: p.name, description: p.description ?? "", category_id: p.category_id ?? "", disclosure: p.disclosure ?? "",
    brand: p.brand ?? "", product_type: p.product_type ?? "", tags: p.tags.join(", "), details: p.details.map((d) => ({ ...d })),
    follow_up_template: p.follow_up_template ?? "", follow_up_template_language: p.follow_up_template_language ?? "",
    follow_up_after_days: p.follow_up_after_days?.toString() ?? "", repurchase_after_days: p.repurchase_after_days?.toString() ?? "",
    // Older responses have no cod_available: treat as allowed (the column defaults to true).
    cod_available: p.cod_available !== false,
    publishAt: toLocalInput(p.publish_at, timeZone), hideAt: toLocalInput(p.hide_at, timeZone),
    digital: p.is_digital, digitalUrl: p.digital_url ?? "", digitalMediaId: p.digital_media_id,
    bundle: p.is_bundle, parts: p.bundle_parts.map((x) => ({ variantId: x.variant_id, quantity: String(x.quantity), label: `${x.name} · ${x.sku}` })),
    images: p.images.map((i) => ({ ...(i.media_id ? { media_id: i.media_id, display: i.display_url } : { url: i.url ?? "", display: i.url }), ...(i.alt && { alt: i.alt }) })),
    options: optionsOf(active),
    rows: active.length ? active.map((v) => rowOf(v, p.currency, p.images)) : [freshRow({})],
    listing: searchListingValues(p),
    video: p.video_url ?? "", related: p.related ?? [],
    highlights: p.highlights ?? "", buyButton: p.buy_button_text ?? "",
  };
}

/** Archived variants of the product, so a combination typed again restores its old variant (same id and SKU). */
export const archivedPool = (p: ShopProduct | null): VariantRow[] =>
  (p?.variants ?? []).filter((v) => v.archived).map((v) => ({ ...rowOf(v, p!.currency, p!.images), stock: v.track_inventory ? String(v.on_hand) : "" }));

// ------------------------------------------------------------ validation

export type RowErrorKey = "sku" | "price" | "compareAt" | "cost" | "barcode" | "tax" | "hsn" | "weight" | "stock" | "preorderShipDate" | "preorderCap";
export interface FormErrors {
  name: boolean;
  tags: boolean;
  details: boolean;
  followUp: boolean;
  schedule: boolean;
  digital: boolean;
  bundle: boolean;
  options: boolean;
  listing: boolean;
  video: boolean;
  /** Per row key: the fields with a problem. */
  rows: Record<string, RowErrorKey[]>;
}

const dayOk = (text: string) => !text.trim() || (/^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= 365);
export const tagList = (tags: string) => tags.split(",").map((x) => x.trim()).filter(Boolean);

export function rowErrors(r: VariantRow, currency: string | null): RowErrorKey[] {
  const out: RowErrorKey[] = [];
  if (r.sku.trim() && !/^[A-Za-z0-9._-]{1,64}$/.test(r.sku.trim())) out.push("sku");
  if (moneyInput(r.price, currency) === undefined) out.push("price");
  if (moneyInput(r.compareAt, currency) === undefined) out.push("compareAt");
  if (moneyInput(r.cost, currency) === undefined) out.push("cost");
  if (r.barcode.trim() && !/^[A-Za-z0-9-]{4,32}$/.test(r.barcode.trim())) out.push("barcode");
  if (percentToBps(r.tax) === undefined) out.push("tax");
  if (r.hsn.trim() && !/^[0-9]{4,8}$/.test(r.hsn.trim())) out.push("hsn");
  const w = r.weight.trim();
  if (w && !(/^\d+$/.test(w) && Number(w) <= 1_000_000)) out.push("weight");
  const s = r.stock.trim();
  if (r.track && s && !(/^\d+$/.test(s) && Number(s) <= 1_000_000 && Number(s) >= r.reserved)) out.push("stock");
  if (r.preorder && !/^\d{4}-\d{2}-\d{2}$/.test(r.shipDate)) out.push("preorderShipDate");
  const c = r.cap.trim();
  if (r.preorder && c && !(/^\d+$/.test(c) && Number(c) >= 1 && Number(c) <= 1_000_000)) out.push("preorderCap");
  return out;
}

export function validate(f: ProductFormState, currency: string | null, timeZone: string): FormErrors {
  const tags = tagList(f.tags);
  const publish = fromLocalInput(f.publishAt, timeZone), hide = fromLocalInput(f.hideAt, timeZone);
  const urlOk = f.digitalUrl.trim() === "" || /^https:\/\/\S+$/.test(f.digitalUrl.trim());
  const rows: Record<string, RowErrorKey[]> = {};
  for (const r of f.rows) { const e = rowErrors(r, currency); if (e.length) rows[r.key] = e; }
  return {
    name: !f.name.trim() || f.name.trim().length > 200,
    tags: tags.length > 20 || tags.some((x) => x.length > 40),
    details: !f.details.every((d) => (!d.label.trim() && !d.value.trim()) || (d.label.trim() && d.value.trim())),
    followUp: !dayOk(f.follow_up_after_days) || !dayOk(f.repurchase_after_days)
      || (!!f.follow_up_template.trim() && f.follow_up_template_language.trim().length < 2),
    schedule: publish === undefined || hide === undefined || (!!publish && !!hide && new Date(hide).getTime() <= new Date(publish).getTime()),
    digital: f.digital && (!urlOk || (f.digitalMediaId !== null ? f.digitalUrl.trim() !== "" : f.digitalUrl.trim() === "")),
    bundle: f.bundle && (f.digital || !f.parts.length || !f.parts.every((p) => /^\d+$/.test(p.quantity) && Number(p.quantity) >= 1 && Number(p.quantity) <= 99)),
    options: f.rows.length < 1 || f.rows.length > 100,
    listing: !searchListingValid(f.listing),
    video: !!f.video.trim() && !productVideo(f.video.trim()),
    rows,
  };
}

export const hasErrors = (e: FormErrors) =>
  e.name || e.tags || e.details || e.followUp || e.schedule || e.digital || e.bundle || e.options || e.listing || e.video || Object.keys(e.rows).length > 0;

// ------------------------------------------------------------ the Save body

const indexOfImage = (images: FormImage[], key: string | null) => {
  const i = key ? images.findIndex((x) => imageKey(x) === key) : -1;
  return i >= 0 ? i : null;
};
const imageRef = (i: FormImage) => ({ ...("media_id" in i && i.media_id ? { media_id: i.media_id } : { url: (i as { url: string }).url }), alt: i.alt?.trim() || null });

/** The Save body. Photos are sent only when they changed (sending them recreates the image rows). */
export function bodyOf(f: ProductFormState, currency: string | null, base: ProductFormState | null, version: number | null, timeZone: string): ProductFormBody {
  const intOrNull = (text: string) => (text.trim() ? Number(text.trim()) : null);
  const followUp = f.follow_up_template.trim();
  const imagesChanged = !base || JSON.stringify(f.images.map(imageRef)) !== JSON.stringify(base.images.map(imageRef));
  const physical = !f.bundle && !f.digital;
  const variants: VariantRowBody[] = f.rows.map((r) => ({
    id: r.id, option_values: r.option_values, sku: r.sku.trim(),
    price_minor: moneyInput(r.price, currency) ?? null, compare_at_minor: moneyInput(r.compareAt, currency) ?? null,
    cost_minor: moneyInput(r.cost, currency) ?? null, barcode: r.barcode.trim() || null,
    tax_rate_bps: percentToBps(r.tax) ?? null, hsn_code: r.hsn.trim() || null, track_inventory: r.track,
    weight_grams: intOrNull(r.weight), image_index: indexOfImage(f.images, r.image),
    ...(physical || r.preorder ? { preorder: physical && r.preorder, preorder_ship_date: physical && r.preorder ? r.shipDate : null,
      preorder_cap: physical && r.preorder ? intOrNull(r.cap) : null } : {}),
    ...(r.track ? { stock: r.stock.trim() ? Number(r.stock.trim()) : r.id ? r.baseOnHand : 0, expected_on_hand: r.baseOnHand } : {}),
  }));
  return {
    ...(version !== null ? { version } : {}),
    name: f.name.trim(), description: f.description.trim() || null, disclosure: f.disclosure.trim() || null, category_id: f.category_id || null,
    brand: f.brand.trim() || null, product_type: f.product_type.trim() || null, tags: tagList(f.tags),
    details: f.details.filter((d) => d.label.trim() || d.value.trim()).map((d) => ({ label: d.label.trim(), value: d.value.trim() })),
    follow_up_template: followUp || null, follow_up_template_language: followUp ? f.follow_up_template_language.trim() || null : null,
    follow_up_after_days: followUp ? intOrNull(f.follow_up_after_days) : null, repurchase_after_days: intOrNull(f.repurchase_after_days),
    cod_available: f.cod_available,
    publish_at: fromLocalInput(f.publishAt, timeZone) ?? null, hide_at: fromLocalInput(f.hideAt, timeZone) ?? null, is_digital: f.digital, is_bundle: f.bundle,
    digital_media_id: f.digital ? f.digitalMediaId : null, digital_url: f.digital && f.digitalMediaId === null ? f.digitalUrl.trim() || null : null,
    ...(imagesChanged ? { images: f.images.map(imageRef) } : {}),
    ...searchListingPayload(f.listing, base?.listing),
    video_url: f.video.trim() || null, related_ids: f.related.map((p) => p.id),
    highlights: f.highlights.trim() || null, buy_button_text: f.buyButton.trim() || null,
    variants,
    ...(f.bundle ? { parts: f.parts.map((p) => ({ variant_id: p.variantId, quantity: Number(p.quantity) })) } : {}),
  };
}

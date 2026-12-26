/** A change of a linked section that its pages have no room for: nothing moves on, and nothing says it worked. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { FieldValues, ShopDocument } from "@/lib/commerce/shop-sections";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { emptyContent, newSection, SECTION_SPECS, SHOP_CONTENT_LIMITS } from "@/lib/commerce/shop-sections";
import { EMPTY_THEME } from "@/lib/commerce/shop-templates";
import { putBlocks } from "./builder-block-menu";
import { BuilderProvider, useBuilder, type Builder } from "./builder-context";
import { linkToPage } from "./builder-links";
import { sectionsOf, withSections } from "./builder-pages";
import { useSectionWriter } from "./builder-writer";

const mocks = vi.hoisted(() => ({ said: [] as string[], answer: { section: null as unknown } }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({}), usePathname: () => "" }));
vi.mock("next-intl", () => ({ useTranslations: () => Object.assign((key: string) => key, { has: () => false }), useLocale: () => "en" }));
vi.mock("@/hooks/use-can", () => ({ useCan: () => true }));
vi.mock("@/lib/auth/client", () => ({ authFetch: async () => ({ ok: true, status: 200, json: async () => mocks.answer }) }));
vi.mock("sonner", () => ({ toast: { error: (text: string) => { mocks.said.push(`error ${text}`); }, success: (text: string) => { mocks.said.push(`success ${text}`); } } }));

const lists = (n: number): FieldValues[] => Array.from({ length: n }, () => ({ kind: "products" }));
/** A blank section on Home and on the cart page, which has all the product lists it can have. */
function fullShop(): ShopDocument {
  const doc: ShopDocument = { template: "wellness", theme: EMPTY_THEME, ...emptyContent(), sections: [{ ...newSection("blocks", "blk001"), items: [{ kind: "text", text: "Hello" }] }] };
  const linked = linkToPage(doc, "blk001", "cart")!.doc;
  return withSections(linked, "cart", [...sectionsOf(linked, "cart"), { ...newSection("blocks", "blk009"), items: lists(SHOP_CONTENT_LIMITS.productBlocks) }]);
}
/** The builder as it is first drawn, and the AI writer of the linked section. */
function open() {
  const draft = fullShop();
  const view = { accountId: "a", userId: null, draft, draftVersion: 1, mediaUrls: {}, preview: { products: [] } } as unknown as ThemeEditorView;
  const found = {} as { builder: Builder; writer: ReturnType<typeof useSectionWriter> };
  const Probe = () => {
    const builder = useBuilder(), writer = useSectionWriter(draft.sections[0]);
    Object.assign(found, { builder, writer });
    return null;
  };
  renderToStaticMarkup(<BuilderProvider initial={view}><Probe /></BuilderProvider>);
  return { ...found, section: draft.sections[0] };
}

describe("a refused change of a linked section", () => {
  beforeEach(() => { mocks.said.length = 0; });

  it("is told to the one who asked for it", () => {
    const { builder } = open();
    expect(builder.setSection("blk001", { items: lists(1) })).toBe(false);
    expect(mocks.said).toEqual(["error linked.tooManyLists"]);
    expect(builder.setSection("blk001", { items: [] })).toBe(true);
  });

  it("leaves the selection where it was", () => {
    const { builder, section } = open(), picked: (number | null)[] = [];
    const blocks = {
      spec: SECTION_SPECS.blocks.items!, items: section.items, id: section.id, name: String, empty: () => ({}), active: 0, section,
      onPick: (i: number | null) => { picked.push(i); }, onChange: (items: FieldValues[]) => builder.setSection(section.id, { items }),
    };
    expect(putBlocks(blocks, { items: [...section.items, ...lists(1)], at: 1 })).toBe(false);
    expect(picked).toEqual([]);
    expect(putBlocks(blocks, { items: [...section.items, { kind: "line" }], at: 1 })).toBe(true);
    expect(picked).toEqual([1]);
  });

  it("is not called done when the AI wrote it, and offers no undo", async () => {
    const { writer, section } = open();
    mocks.answer.section = { ...section, items: [...section.items, ...lists(1)] };
    await writer.write();
    expect(mocks.said).toEqual(["error linked.tooManyLists"]);
    mocks.said.length = 0;
    mocks.answer.section = { ...section, items: [{ kind: "text", text: "New words" }] };
    await writer.write();
    expect(mocks.said).toEqual(["success sectionDone"]);
  });
});

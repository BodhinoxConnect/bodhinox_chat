import { describe, expect, it, vi } from "vitest";
import { emptyContent, parseSection, parseShopDocument, reviewsKey, type ShopDocument } from "@/lib/commerce/shop-sections";
import { EMPTY_THEME, resolveTheme } from "@/lib/commerce/shop-templates";
import { checkDraft, lookThrough, weakCss, weakWords } from "./builder-check";
import { clearUnfinished, keepUnfinished, unfinishedKey, unfinishedOf } from "./builder-unfinished";

vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "", useSearchParams: () => new URLSearchParams() }));

const UNKNOWN = "44444444-4444-4444-8444-444444444444";
const ID = "11111111-1111-4111-8111-111111111111", GONE = "22222222-2222-4222-8222-222222222222";
const known = {
  name: "Demo", whatsappPhone: "911234567890", products: [{ id: ID }], gone: [GONE], tree: [{ id: ID, name: "Cat", parentId: null }],
  collections: [{ id: ID, slug: "new", title: "New", published: true, productIds: [] }, { id: GONE.replace(/2/g, "3"), slug: "soon", title: "Soon", published: false, productIds: [] }],
  facts: { shippingRates: [{ name: "India", feeMinor: 0, minSubtotalMinor: 0 }], legalName: "Demo Ltd", address: null },
} as unknown as Parameters<typeof checkDraft>[2];
const contact = { phone: "+911234567890", email: null, address: null, hours: null };
const doc = (patch: Record<string, unknown>): ShopDocument => parseShopDocument({ template: "wellness", theme: EMPTY_THEME, ...emptyContent(), sections: [], footer: { contact }, ...patch });
const text = (words: string, more = {}) => ({ id: "txt001", type: "text", settings: { text: words }, items: [], ...more });
const blocks = (items: Record<string, unknown>[], more = {}) => ({ id: "blk001", type: "blocks", settings: {}, items, ...more });
const button = (buttonLink: string) => blocks([{ kind: "button", buttonLabel: "Go", buttonLink }]);
const look = (patch: Record<string, unknown>, facts = known) => lookThrough(doc(patch), resolveTheme("wellness", {}), facts);
const said = (patch: Record<string, unknown>) => look(patch).map((f) => (f.why ? `${f.group} ${f.why}` : f.group));

describe("a link to a section", () => {
  it("is worth a look when only some visitors see the section, not when one for everyone has the name too", () => {
    const aimed = text("Hi", { style: { anchor: "sale" }, visitors: { from: ["google"] } });
    expect(said({ sections: [button("/#sale"), aimed] })).toEqual(["hidden someVisitors"]);
    expect(said({ sections: [button("/#sale"), { ...aimed, visitors: undefined }] })).toEqual([]);
  });
});

describe("a section of reviews", () => {
  const section = (settings = {}) => ({ id: "rev001", type: "shop_reviews", settings, items: [] });
  const read = (latest: unknown[]) => ({ ...known, reviews: { [reviewsKey({})]: { summary: null, latest } } }) as typeof known;
  it("is empty only when its reviews were looked for and are not there", () => {
    for (const part of [section(), blocks([{ kind: "reviews" }])]) {
      expect(look({ sections: [part] }, read([])).map((f) => f.group)).toEqual(["empty"]);
      expect(look({ sections: [part] }, read([{}]))).toEqual([]);
    }
    expect(look({ sections: [section({ reviewOrder: "best" })] }, read([]))).toEqual([]);
  });
});

describe("the check before publishing", () => {
  it("finds nothing in a shop that is in order, so publishing has no extra step", () => {
    expect(said({ sections: [text("Hello"), { ...button("/all"), id: "blk002" }], menu: [{ label: "All", link: "/all" }, { label: "Contact", link: "/pages/contact" }] })).toEqual([]);
  });

  it("finds links that lead nowhere, and says what is gone", () => {
    expect(said({ sections: [button("/pages/sale")] })).toEqual(["link page"]);
    expect(said({ sections: [button("/pages/about")] })).toEqual(["link page"]);
    expect(said({ sections: [button("/#offers")] })).toEqual(["link section"]);
    expect(said({ sections: [button(`/c/${GONE}`)] })).toEqual(["link category"]);
    expect(said({ sections: [button("/collections/old")] })).toEqual(["link collection"]);
    expect(said({ sections: [text("See [this](/pages/sale)")] })).toEqual(["link page"]);
    expect(said({ sections: [blocks([{ kind: "product", product: GONE }, { kind: "line" }])] })).toEqual(["link product"]);
    expect(said({ menu: [{ label: "A", link: "/all", under: [{ label: "B", link: "/collections/old" }] }], footer: { contact, links: [{ label: "C", link: "/#x" }] } })).toEqual(["link collection", "link section"]);
  });
  it("finds links to a product that is gone wherever they are, until it is picked again", () => {
    expect(said({ sections: [button(`/p/${GONE}`), { ...text(`See [it](/p/${GONE})`), id: "txt002" }], menu: [{ label: "A", link: `/p/${GONE}` }] })).toEqual(["link product", "link product", "link product"]);
    expect(look({ sections: [button(`/p/${GONE}`)] }, { ...known, products: [{ id: GONE }] } as unknown as typeof known)).toEqual([]);
  });
  it("says nothing about what it cannot know or what is not drawn", () => {
    expect(said({ sections: [button(`/p/${UNKNOWN}`)] })).toEqual([]);
    expect(said({ sections: [blocks([{ kind: "product", product: UNKNOWN }, { kind: "line" }])] })).toEqual([]);
    expect(said({ sections: [button("https://elsewhere.example/x")] })).toEqual([]);
    expect(said({ sections: [blocks([{ kind: "text", text: "Hi" }, { kind: "button", buttonLink: "/pages/sale" }])] })).toEqual([]);
    expect(said({ sections: [text("Hi"), { ...button("/pages/sale"), id: "blk002", hidden: true }] })).toEqual([]);
    expect(said({ sections: [blocks([{ kind: "text", text: "Hi" }, { kind: "button", buttonLabel: "Go", buttonLink: "/pages/sale", hide: "yes" }])] })).toEqual([]);
  });

  it("finds a menu that leads to a hidden section, but not to a hidden page, which the menu leaves out by itself", () => {
    const hidden = text("Offers", { hidden: true, style: { anchor: "offers" } });
    const [found] = look({ sections: [hidden], menu: [{ label: "Offers", link: "/#offers" }] });
    expect(found).toMatchObject({ group: "hidden", why: "hiddenSection", selection: { kind: "header" } });
    const customPages = [{ id: "page01", slug: "sale", title: "Sale", hidden: true, sections: [] }];
    expect(said({ customPages, menu: [{ label: "Sale", link: "/pages/sale" }] })).toEqual([]);
    expect(said({ customPages, sections: [button("/pages/sale")] })).toEqual(["hidden hiddenPage"]);
    expect(said({ sections: [button("/collections/soon")] })).toEqual(["hidden hiddenCollection"]);
  });

  it("finds empty sections and opens the right one on its page", () => {
    const empty = { id: "gal001", type: "gallery", settings: {}, items: [{}] };
    expect(look({ pageSections: { cart: [empty] } })).toMatchObject([{ group: "empty", page: "cart", workspace: "sections", selection: { kind: "section", id: "gal001" } }]);
    expect(said({ sections: [blocks([]), { ...blocks([{ kind: "heading" }]), id: "blk002" }, { id: "sign01", type: "signup", settings: {}, items: [] }] })).toEqual(["empty", "empty"]);
  });
  it("does not call a list of products empty when its collection or category is there", () => {
    const list = (item: Record<string, unknown>) => said({ sections: [blocks([{ kind: "products", ...item }])] });
    expect(list({ collection: ID })).toEqual([]);
    expect(list({ category: ID })).toEqual([]);
    expect(list({ category: GONE })).toEqual(["empty", "link category"]);
  });
  it("finds a tab with a title or words alone", () => {
    const tabs = (more: Record<string, unknown>) => look({ sections: [blocks([{ kind: "tabs", tab1: "Care", tabText1: "Cold", ...more }])] });
    expect(tabs({})).toEqual([]);
    expect(tabs({ tab2: "Size" })).toMatchObject([{ group: "unfinished", why: "tabWords", selection: { item: 0 } }]);
    expect(tabs({ tabText3: "Alone" })).toMatchObject([{ group: "unfinished", why: "tabTitle" }]);
  });
  it("finds a window with a button or words alone, and lets an icon beside words go without a description", () => {
    const one = (item: Record<string, unknown>) => look({ sections: [blocks([{ kind: "text", text: "Hi" }, item])] });
    expect(one({ kind: "popup", buttonLabel: "Care" })).toMatchObject([{ group: "unfinished", why: "popupWords", selection: { item: 1 } }]);
    expect(one({ kind: "popup", text: "Cold" })).toMatchObject([{ group: "unfinished", why: "popupLabel" }]);
    expect(one({ kind: "popup" })).toEqual([]);
    expect(one({ kind: "popup", buttonLabel: "Care", heading: "Cold" })).toEqual([]);
    expect(one({ kind: "icon", text: "Hand made", image: "https://a.example/a.png" })).toEqual([]);
    expect(one({ kind: "icon", image: "https://a.example/a.png" })).toMatchObject([{ group: "picture" }]);
  });
  it("looks at the link of a whole slide, also without words on a button", () => {
    const slides = (press?: string) => look({ sections: [{ id: "sli001", type: "slideshow", settings: press ? { press } : {}, items: [{ heading: "Hi", buttonLink: "/collections/nowhere" }] }] });
    expect(slides()).toEqual([]);
    expect(slides("all")).toMatchObject([{ group: "link", why: "collection", selection: { item: 0 } }]);
  });
  it("says nothing about the second button of a banner that is one link or a picture alone", () => {
    const banner = (settings: Record<string, unknown>) => look({ sections: [{ id: "ban001", type: "banner", items: [], settings: { image: "https://a.example/a.png", alt: "Sale", buttonLink: "/all", button2Label: "More", button2Link: "/collections/nowhere", ...settings } }] });
    expect(banner({})).toMatchObject([{ group: "link", why: "collection" }]);
    expect(banner({ press: "all" })).toEqual([]);
    expect(banner({ press: "picture" })).toEqual([]);
    expect(banner({ press: "picture", buttonLink: "/collections/nowhere" })).toMatchObject([{ group: "link", why: "collection" }]);
  });
  it("compares the announcement's words with the offer bar where that is on, and opens the header", () => {
    const theme = resolveTheme("wellness", { design: { news: { text: "#111111" } }, colors: { background: "#ffffff", surface: "#ffffff", text: "#111111", primary: "#ffffff", accent: "#ffffff" } });
    const news = (on: boolean) => lookThrough(doc(on ? { modules: { promo_bar: { on: true, settings: {}, items: [{ text: "Hi" }] } } } : {}), theme, known).filter((f) => f.design === "news");
    expect(news(false)).toEqual([]);
    expect(news(true)).toMatchObject([{ group: "contrast", workspace: "sections", selection: { kind: "header" } }]);
  });
  it("names what waits in a field, and own CSS only where it is drawn", () => {
    const there = (patch: Record<string, unknown>) => lookThrough(doc(patch), resolveTheme("wellness", {}), known, () => true).map((f) => [f.why, f.tab]);
    expect(there({ sections: [text("Hi")] })).toEqual([["video", "content"], ["css", "design"]]);
    expect(there({ pageSections: { cart: [text("Hi")] } })).toEqual([["video", "content"]]);
  });
  it("names own CSS that is not used in its section", () => {
    const css = "h2{color:#222222}", signup = { id: "sig001", type: "signup", settings: {}, items: [], style: { css } };
    expect(look({ sections: [signup] }).filter((f) => f.why?.startsWith("css"))).toMatchObject([{ group: "unfinished", why: "cssOff", tab: "design", selection: { id: "sig001" } }]);
    expect(look({ sections: [{ id: "txt001", type: "text", settings: { text: "Hi" }, items: [], style: { css } }] }).filter((f) => f.why?.startsWith("css"))).toEqual([]);
  });
  it("names a linked section once", () => {
    const linked = { linked: "labcd1" };
    expect(said({ sections: [{ ...button("/pages/sale"), ...linked }], pageSections: { cart: [{ ...button("/pages/sale"), ...linked, id: "blk002" }] } })).toEqual(["link page"]);
  });

  it("finds pictures without a description, only where one can be written", () => {
    const image = "https://a.example/a.png";
    expect(look({ sections: [blocks([{ kind: "line" }, { kind: "image", image }])] })).toMatchObject([{ group: "picture", selection: { item: 1 } }]);
    expect(said({ sections: [blocks([{ kind: "image", image, alt: "A cup" }]), { ...blocks([{ kind: "text", text: "Hi" }], { settings: { image } }), id: "blk002" }] })).toEqual([]);
  });

  it("finds missing contact and policy details", () => {
    expect(said({ footer: {} })).toEqual(["missing contact"]);
    const bare = { ...known, facts: { shippingRates: [], legalName: null, address: null } } as unknown as typeof known;
    expect(look({}, bare)).toMatchObject([{ why: "shipping", page: "shipping", workspace: "pages" }, { why: "terms" }]);
    expect(look({ policies: { shipping: "We ship on Mondays.", terms: "Our terms." } }, bare)).toEqual([]);
  });

  it("never stands in the way when it fails itself", () => {
    expect(checkDraft(doc({}), resolveTheme("wellness", {}), {} as never)).toEqual([]);
  });
});

describe("what waits in a field", () => {
  it("is there until the saved value is another one, for every linked section", () => {
    const key = unfinishedKey({ id: "txt001", linked: "labcd1" }, "css");
    expect(key).toBe(unfinishedKey({ id: "txt002", linked: "labcd1" }, "css"));
    keepUnfinished(key, "a{", "a{color:red}");
    expect(unfinishedOf(key, "a{color:red}")).toBe("a{");
    expect(unfinishedOf(key, null)).toBe(null);
    clearUnfinished();
    expect(unfinishedOf(key, "a{color:red}")).toBe(null);
  });
});

describe("words that are hard to read", () => {
  const theme = resolveTheme("wellness", { colors: { background: "#ffffff", surface: "#f4f4f4", text: "#111111" } });
  const weak = (raw: Record<string, unknown>) => weakWords(parseSection(raw, "s"), theme);
  it("looks at the words under slides, which are on the page", () => {
    const slides = (settings: object) => weak({ id: "sec001", type: "slideshow", settings, items: [{ heading: "Hi" }], style: { textColor: "#ffffff" } });
    expect(slides({ wordsAt: "below" })).toEqual([null]);
    expect(slides({})).toEqual([]);
  });
  it("are found on the section's color, the block's own and that of the group around it", () => {
    expect(weak(text("Hi", { style: { back: "color", backColor: "#eeeeee", textColor: "#dddddd" } }))).toEqual([null]);
    expect(weak(text("Hi", { style: { back: "color", backColor: "#111111", textColor: "#dddddd" } }))).toEqual([]);
    expect(weak(blocks([{ kind: "text", text: "Hi", textColor: "#eeeeee" }, { kind: "text", text: "Hi", textColor: "#eeeeee", fill: "#222222" }]))).toEqual([0]);
    expect(weak(blocks([{ kind: "group", groupId: "g1", fill: "#222222" }, { kind: "text", text: "Hi", textColor: "#eeeeee", inGroup: "g1" }, { kind: "text", text: "Hi", textColor: "#333333", inGroup: "g1" }]))).toEqual([2]);
  });
  it("need less when they are large, and nobody knows over a picture", () => {
    const grey = "#8a8a8a";
    expect(weak(blocks([{ kind: "heading", text: "Hi", textColor: grey }, { kind: "text", text: "Hi", textColor: grey }]))).toEqual([1]);
    expect(weak(blocks([{ kind: "text", text: "Hi", textColor: "#ffffff" }], { settings: { image: "https://a.example/a.png" } }))).toEqual([]);
    expect(weak(text("Hi", { style: { back: "picture", backImage: "https://a.example/a.png", textColor: "#ffffff" } }))).toEqual([]);
  });
  it("are found in own CSS where both colors are known", () => {
    const of = (type: string, text: string, more = {}, settings = {}, items: object[] = []) => weakCss(parseSection({ id: "txt001", type, settings, items, style: { css: text, ...more } }, "s"), theme);
    const css = (text: string, more = {}) => of("text", text, more, { text: "Hi" });
    for (const bad of ["section{color:#fff}", "section{background:#111;color:#222}", "section{background:#111}", "link{color:white;background-color:white}", "section{background:#111;color:#fff} text{color:#222}", "link{color:var(--shop-bg)}", "@media(max-width:767px){p{color:#eee}}", "button{color:red;background:red}",
      "link:hover{color:#fff}", "button{color:#fff;background:#000} button:hover{background:#fff}", "section{background:linear-gradient(#fff,#000);color:#fff}", "section { background-image: linear-gradient(#000,#000); background-color: #fff; color: #fff }", "button{color:#000;background:linear-gradient(#fff,#111)}"]) expect(css(bad)).toBe(true);
    for (const good of ["section{background:#111;color:#fff}", "text{color:#222}", "section{background:linear-gradient(#300,#003);color:#fff}", "button{color:#fff}", "text{text-align:center}"]) expect(css(good)).toBe(false);
    expect(css("text{color:#fff}", { back: "picture", backImage: "https://a.example/a.png" })).toBe(false);
    expect(of("offer", "p { color: var(--shop-primary) }", {}, { heading: "Hi" })).toBe(true);
    expect(of("announcement", "a { color: var(--shop-accent) }", {}, { text: "Hi" })).toBe(true);
    expect(of("banner", "p { color: #ffffff }", {}, { heading: "Hi", style: "full", image: "https://a.example/a.png" })).toBe(false);
    expect(of("banner", "p { color: #ffffff }", {}, { heading: "Hi", style: "split", image: "https://a.example/a.png" })).toBe(true);
  });
  it("count with the palette's color of now", () => {
    expect(weak(blocks([{ kind: "text", text: "Hi", textColor: "@background" }]))).toEqual([0]);
    expect(weak(blocks([{ kind: "text", text: "Hi", textColor: "@text" }]))).toEqual([]);
  });
});

describe("a planned, form or articles section", () => {
  const section = (type: string, settings: Record<string, unknown> = {}, more = {}) => ({ id: "new001", type, settings, items: [], ...more });
  const told = { ...known, forms: { [ID]: { key: "k", name: "Ask us" } }, posts: { "3 ": [] } } as typeof known;
  const why = (s: object, facts = told) => look({ sections: [s] }, facts).map((f) => (f.why ? `${f.group} ${f.why}` : f.group));
  it("is worth a look when it ends before it starts", () => {
    const style = { from: "2027-01-02T00:00:00.000Z", until: "2027-01-01T00:00:00.000Z" };
    expect(why(text("Hi", { style }))).toEqual(["unfinished dates"]);
    expect(why(text("Hi", { style: { from: style.until, until: style.from } }))).toEqual([]);
  });
  it("needs a form that is live", () => {
    expect(why(section("form"))).toEqual(["empty noForm"]);
    expect(why(section("form", { form: UNKNOWN }))).toEqual(["empty noForm"]);
    expect(why(section("form", { form: ID }))).toEqual([]);
  });
  it("needs an article, where the builder knows", () => {
    expect(why(section("blog_posts"))).toEqual(["empty noArticle"]);
    expect(why(section("blog_posts", { tag: "care" }))).toEqual([]);
  });
});

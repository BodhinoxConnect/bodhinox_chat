// The link page card (fix-h): what Save sends, when the address field and each note show, the switch off, and every language.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { LinkPageView } from "@/lib/commerce/link-page";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("@/components/inbox/media-library/media-picker", async (original) => ({ ...(await original<object>()), MediaPicker: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
afterAll(() => vi.unstubAllGlobals());

import { addToGallery } from "./link-page-gallery-fields";
import { galleryRefusal, linkPageBody, LinkPageForm, linkPageShown } from "./link-page-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const off: LinkPageView = { enabled: false, bio: "Hi", links: [], featured_product_ids: [], url: null, image: null, image_url: null, seo_title: null, seo_description: null };
const fresh: LinkPageView = { ...off, max_links: 100, handle: null, handle_suggestion: "my-shop", shop_published: false, standalone_allowed: true };
const form = (page: LinkPageView, locale = "en", canEdit = true, refused: ReturnType<typeof galleryRefusal> = null) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">
    <LinkPageForm page={page} products={[]} handle="my-shop" canEdit={canEdit} busy={false} refused={refused} onChange={() => {}} onHandle={() => {}} onSave={() => {}} />
  </NextIntlClientProvider>);
const FIELD = 'id="lp-handle"';

describe("link page card", () => {
  it("sends and asks for an address only when the page is being turned on", () => {
    const saved = { enabled: false, bio: "Hi", links: [], featured_product_ids: [], image: null, seo_title: null, seo_description: null };
    expect(linkPageBody(fresh, "my-shop", null)).toEqual(saved);
    expect(form(fresh)).not.toContain(FIELD);
    expect(linkPageBody({ ...fresh, enabled: true }, "my-shop", null)).toEqual({ ...saved, enabled: true, handle: "my-shop" });
    expect(form({ ...fresh, enabled: true })).toContain(FIELD);
    // An address already claimed, a plan without the page, and the switch off.
    for (const page of [{ ...fresh, handle: "tea" }, { ...fresh, standalone_allowed: false }, off]) {
      expect(linkPageBody({ ...page, enabled: true }, "my-shop", null)).toEqual({ ...saved, enabled: true });
      expect(form({ ...page, enabled: true })).not.toContain(FIELD);
    }
  });

  it("shows before the store is set up only while the switch is on", () => {
    expect([linkPageShown(fresh, true), linkPageShown(off, true), linkPageShown(off, false)]).toEqual([true, false, true]);
  });

  it.each(["en", "es", "ko", "pt", "hi"])("says who can see the page (%s)", (locale) => {
    const texts = messages(locale).Commerce.settings.marketing.linkPage as Record<string, string>;
    const notes = ["standaloneLocked", "standaloneClosed", "standaloneStays", "standaloneHint", "standaloneSave"];
    const shown = (page: LinkPageView) => { const html = form(page, locale); return notes.filter((key) => html.includes(texts[key])); };
    const claimed = { ...fresh, enabled: true, handle: "tea" };
    expect(shown({ ...fresh, standalone_allowed: false })).toEqual(["standaloneLocked"]);
    expect(shown({ ...claimed, shop_published: true, url: "https://x.test/s/tea/links" })).toEqual(["standaloneStays"]);
    expect(shown({ ...claimed, url: "https://x.test/s/tea/links" })).toEqual(["standaloneHint"]);
    expect(shown(claimed)).toEqual(["standaloneSave"]);
    // A password or coming-soon shop keeps the page closed, published or not.
    expect(shown({ ...claimed, shop_locked: true })).toEqual(["standaloneClosed"]);
    expect(shown({ ...claimed, shop_locked: true, shop_published: true, url: "https://x.test/s/tea/links" })).toEqual(["standaloneClosed"]);
    for (const page of [fresh, { ...claimed, enabled: false }, { ...claimed, shop_published: true, standalone_allowed: false }, { ...off, enabled: true }]) expect(shown(page)).toEqual([]);
  });

  it("shows and sends the own title, description and picture; agents only read them (backlog 307)", () => {
    const own = { ...fresh, image: "media:abc", image_url: "/signed/abc.png", seo_title: "Tea links ", seo_description: "All our teas" };
    expect(linkPageBody(own, "my-shop", null)).toMatchObject({ image: "media:abc", seo_title: "Tea links", seo_description: "All our teas" });
    expect(linkPageBody(own, "my-shop", null)).not.toHaveProperty("image_url");
    const texts = messages("en").Commerce;
    const html = form(own);
    expect(html).toContain('src="/signed/abc.png"');
    expect(html).toContain('value="Tea links "');
    expect(html).toContain(texts.catalogue.art.remove);
    const read = form(own, "en", false);
    expect(read).toContain('value="Tea links "');
    expect(read).not.toContain(texts.catalogue.art.remove);
    expect(read).not.toContain(texts.catalogue.art.choose);
  });

  it("shows and sends the look only when the server gives one, and only when it changed (backlog 297)", () => {
    const texts = messages("en").Commerce.settings.marketing.linkPage.design;
    expect(form(fresh)).not.toContain(texts.videoHint);
    expect(linkPageBody(fresh, "my-shop", fresh)).not.toHaveProperty("design");
    const page: LinkPageView = { ...fresh, design: { buttons: "soft", video: { id: "v1", filename: "brew.mp4", bytes: 4_404_019 }, phones: false } };
    expect(linkPageBody(page, "my-shop", page)).not.toHaveProperty("design");
    expect(linkPageBody(page, "my-shop", { ...page, design: { buttons: null, video: null, phones: false } })).toMatchObject({ design: { buttons: "soft", video: "v1", phones: false } });
    const allowed = { ...page, design: { ...page.design!, phones: true } };
    expect(linkPageBody(allowed, "my-shop", page)).toMatchObject({ design: { video: "v1", phones: true } });
    const html = form(page);
    for (const text of [texts.looks.soft, "brew.mp4", texts.videoChange, texts.videoRemove]) expect(html).toContain(text);
    // Phones are a choice of their own, with what it costs the visitor; without a video there is nothing to choose.
    expect(html).toContain(texts.phones);
    expect(html).toContain("4.2 MB");
    expect(form({ ...fresh, design: { buttons: null, video: null, phones: false } })).not.toContain(texts.phones);
    const read = form(page, "en", false);
    expect(read).toContain("brew.mp4");
    expect(read).not.toContain(texts.videoRemove);
  });

  it("shows and sends the gallery only when the server gives one; agents only read it (backlog 302)", () => {
    const texts = messages("en").Commerce.settings.marketing.linkPage as Record<string, string>;
    expect(linkPageBody(fresh, "x", null)).not.toHaveProperty("gallery");
    expect(form(fresh)).not.toContain(texts.galleryAdd);
    const gallery = [{ id: "b", alt: "Brewing", kind: "video" as const, filename: "brew.mp4", url: "/v" }, { id: "a", alt: null, kind: "image" as const, filename: "tea.png", url: "/a.png" }];
    const page = { ...fresh, gallery };
    expect(linkPageBody(page, "x", null).gallery).toEqual([{ id: "b", alt: "Brewing" }, { id: "a", alt: null }]);
    expect(linkPageBody({ ...fresh, gallery: [] }, "x", null).gallery).toEqual([]);
    const html = form(page);
    for (const text of [texts.galleryAdd, 'aria-label="Caption for brew.mp4"', 'value="Brewing"', 'src="/a.png"', 'aria-label="Move tea.png up"', 'aria-label="Remove tea.png"']) expect(html).toContain(text);
    const read = form(page, "en", false);
    expect(read).toContain("tea.png");
    for (const text of [texts.galleryAdd, "Move tea.png up", "Remove tea.png"]) expect(read).not.toContain(text);
  });

  it("sends the gallery only when it differs from the one the server gave (backlog 302)", () => {
    const [a, b] = ["a", "b"].map((id) => ({ id, alt: null as string | null, kind: "image" as const, filename: id, url: `/${id}` }));
    const saved = { ...fresh, gallery: [a, b] };
    // Another signed address of the same file is no change.
    expect(linkPageBody({ ...saved, bio: "New", gallery: [{ ...a, url: "/again" }, b] }, "x", saved)).not.toHaveProperty("gallery");
    for (const gallery of [[b, a], [a], [], [a, { ...b, alt: "Tea" }]])
      expect(linkPageBody({ ...saved, gallery }, "x", saved).gallery).toEqual(gallery.map(({ id, alt }) => ({ id, alt })));
  });

  it("shows a refused gallery file or caption at its own row (backlog 302)", () => {
    const text = messages("en").SettingsRedesign.quickReplies.filesChanged as string;
    const page = { ...fresh, gallery: ["a", "b"].map((id) => ({ id, alt: null, kind: "image" as const, filename: `${id}.png`, url: `/${id}` })) };
    for (const field of [undefined, "gallery", "links.0.url", "gallery.7.id", "gallery.0.idx"]) expect(galleryRefusal(page, field)).toBeNull();
    const rows = (field?: string) => form(page, "en", true, galleryRefusal(page, field)).split("<li").slice(1);
    expect(rows("gallery.1.id").map((row) => row.includes(text))).toEqual([false, true]);
    expect(rows("gallery.0.alt").map((row) => row.includes('aria-invalid="true"'))).toEqual([true, false]);
    expect(rows().some((row) => row.includes(text) || row.includes('aria-invalid="true"'))).toBe(false);
  });

  it("adds only a picture or MP4 that is not there yet, up to 6 videos (backlog 302)", () => {
    const file = (id: string, content_type: string) => ({ id, url: `/${id}`, kind: "image" as const, filename: id, content_type, byte_size: 1 });
    const add = (items: Parameters<typeof addToGallery>[0], id: string, type: string) => addToGallery(items, file(id, type));
    expect(add([], "a", "image/png")).toEqual([{ id: "a", alt: null, kind: "image", filename: "a", url: "/a" }]);
    for (const type of ["application/pdf", "video/webm", "image/svg+xml", "audio/mpeg"]) expect(add([], "a", type)).toBe("galleryType");
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `v${i}`, alt: null, kind: "video" as const, filename: "v", url: "/v" }));
    expect(add(six, "v1", "video/mp4")).toBe("galleryTwice");
    expect(add(six, "new", "video/mp4")).toBe("galleryVideosFull");
    expect(add(six, "new", "image/webp")).toHaveLength(7);
  });

  it.each(["en", "es", "ko", "pt", "hi", "bn", "gu", "mr", "pa", "ta", "te", "kn", "ml"])("says when search engines do not list the page (%s)", (locale) => {
    const texts = messages(locale).Commerce.settings.marketing.linkPage as Record<string, string>;
    // The markup escapes quotes.
    const plain = (page: LinkPageView) => form(page, locale).replaceAll("&#x27;", "'");
    expect(plain(fresh)).toContain(texts.sharingAlone);
    expect(plain(fresh)).not.toContain(texts.sharingHint);
    for (const page of [{ ...fresh, shop_published: true }, { ...fresh, shop_locked: true }, { ...fresh, standalone_allowed: false }, off]) {
      expect(plain(page)).toContain(texts.sharingHint);
      expect(plain(page)).not.toContain(texts.sharingAlone);
    }
  });
});

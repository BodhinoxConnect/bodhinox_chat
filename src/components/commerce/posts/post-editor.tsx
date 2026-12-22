"use client";

/**
 * One article: title, picture, the text, short text, author, tags, products, when it goes live and how it shows
 * in search. A save names the version it was read at, so a change made elsewhere meanwhile is never overwritten.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ChevronLeft, ExternalLink, ImagePlus, Loader2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { SearchListingFields, searchListingValid, type SearchListingValues } from "@/components/commerce/catalogue-admin/search-listing-fields";
import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { RichText } from "@/components/shop-public/rich-text";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DatePicker } from "@/components/ui/date-picker";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { isoToZonedInput, timeZoneShortLabel, zonedInputToIso } from "@/lib/time/workspace-time";
import type { PostPublish, PostView } from "@/lib/commerce/shop-posts";
import { RichField } from "@/components/commerce/store-site/builder-rich";
import { PostProducts } from "./post-products";

// The server's bounds (POST_BOUNDS in shop-posts.ts, which the browser cannot import: it reads the database).
const MAX = { title: 160, excerpt: 400, body: 30_000, imageAlt: 200, author: 80, tag: 40, tags: 10, products: 12 };
const ERROR_FIELDS = ["title", "slug", "body", "image", "productIds", "tags", "publishAt", "limit"] as const;

interface Form {
  title: string; excerpt: string; body: string; image: string | null; imageUrl: string | null; imageAlt: string; author: string; tags: string;
  products: Array<{ id: string; name: string }>; listing: SearchListingValues; publish: PostPublish; at: string;
}

const formOf = (post: PostView | null, timeZone: string): Form => ({
  title: post?.title ?? "", excerpt: post?.excerpt ?? "", body: post?.body ?? "", image: post?.image ?? null, imageUrl: post?.imageUrl ?? null,
  imageAlt: post?.imageAlt ?? "", author: post?.author ?? "", tags: post?.tags.join(", ") ?? "", products: post?.products ?? [],
  listing: { slug: post?.slug ?? "", seoTitle: post?.seoTitle ?? "", seoDescription: post?.seoDescription ?? "", seoImageId: "" },
  publish: post?.status === "scheduled" ? "at" : post?.status === "published" ? "now" : "draft",
  at: post?.status === "scheduled" ? isoToZonedInput(post.publishedAt, timeZone) : "",
});

const tagList = (tags: string) => tags.split(/[,،、，]/).map((tag) => tag.trim()).filter(Boolean);

const Group = ({ children }: { children: ReactNode }) => <section className="space-y-4 rounded-group border border-separator bg-grouped-surface p-4 sm:p-6">{children}</section>;

export function PostEditor({ id, handle, canEdit, onClose }: { id: string | null; handle: string; canEdit: boolean; onClose: () => void }) {
  const t = useTranslations("Commerce.posts.editor");
  const tp = useTranslations("Commerce.posts");
  const locale = useLocale();
  const { timeZone, loaded: zoneReady } = useWorkspaceTime();
  const confirm = useConfirm();
  const [post, setPost] = useState<PostView | null>(null);
  // A new post starts empty at once; a saved one is read first (the zone only matters for a planned moment).
  const [form, setForm] = useState<Form | null>(() => (id ? null : formOf(null, timeZone)));
  const [kept, setKept] = useState(() => (id ? "" : JSON.stringify(formOf(null, timeZone))));
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);

  const show = useCallback((next: PostView) => {
    const fresh = formOf(next, timeZone);
    setPost(next);
    setForm(fresh);
    setKept(JSON.stringify(fresh));
  }, [timeZone]);
  const load = useCallback(async (postId: string) => {
    const res = await authFetch(`/api/commerce/posts/${postId}`, { cache: "no-store" }).catch(() => null);
    if (!res?.ok) return setFailed(true);
    show(((await res.json()) as { post: PostView }).post);
  }, [show]);
  // A planned moment is shown in the workspace's zone, so the post is read once that is known.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the answer, not in the effect
    if (id && zoneReady) void load(id);
  }, [id, zoneReady, load]);

  const dirty = !!form && JSON.stringify(form) !== kept;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const back = async () => {
    if (dirty && canEdit && !(await confirm({ title: t("leaveTitle"), body: t("leaveBody"), confirmLabel: t("leave"), destructive: true }))) return;
    onClose();
  };
  const backButton = (
    <button type="button" onClick={() => void back()} className="inline-flex min-h-11 items-center gap-1 text-sm text-muted-foreground hover:text-foreground sm:min-h-8">
      <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />{tp("title")}
    </button>
  );
  if (failed || !form) return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      {backButton}
      {failed && id ? <InlineError message={tp("loadError")} onRetry={() => { setFailed(false); void load(id); }} /> : <PageLoading rows={4} />}
    </div>
  );

  const set = (change: Partial<Form>) => setForm((now) => now && { ...now, ...change });
  const at = form.publish === "at" ? zonedInputToIso(form.at, timeZone) : null;
  const tags = tagList(form.tags);
  const tagsBad = tags.length > MAX.tags || tags.some((tag) => tag.length > MAX.tag);
  const valid = !!form.title.trim() && !tagsBad && searchListingValid(form.listing) && (form.publish !== "at" || !!at);
  const live = post?.status === "published";

  const save = async () => {
    setBusy(true);
    const res = await authFetch(post ? `/api/commerce/posts/${post.id}` : "/api/commerce/posts", {
      method: post ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: form.title, slug: form.listing.slug.trim(), excerpt: form.excerpt, body: form.body, image: form.image, imageAlt: form.imageAlt,
        author: form.author, tags, productIds: form.products.map((p) => p.id), seoTitle: form.listing.seoTitle, seoDescription: form.listing.seoDescription,
        publish: form.publish, publishAt: at, version: post?.version,
      }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { post?: PostView; code?: string; field?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.post) {
      const field = ERROR_FIELDS.find((name) => name === data?.field);
      toast.error(t(data?.code === "conflict" ? "errors.conflict" : field ? `errors.${field}` : "errors.save"));
      return;
    }
    show(data.post);
    toast.success(t("saved"));
  };

  const remove = async () => {
    if (!post || !(await confirm({ title: t("deleteTitle"), body: t("deleteBody", { title: post.title }), confirmLabel: t("delete"), destructive: true }))) return;
    setBusy(true);
    const res = await authFetch(`/api/commerce/posts/${post.id}`, { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return void toast.error(t("errors.delete"));
    toast.success(t("deleted"));
    onClose();
  };

  const off = !canEdit || busy;
  return (
    <form className="mx-auto w-full max-w-6xl space-y-5" data-support-area="commerce.store" onSubmit={(e) => { e.preventDefault(); if (valid && canEdit) void save(); }}>
      {backButton}
      <PageHeader className="mb-0" title={post ? t("editTitle") : tp("add")} primaryAction={(
        <>
          {live && handle && (
            <a href={`/s/${handle}/blog/${post.slug}`} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", className: "min-h-11 sm:min-h-9" })}>
              <ExternalLink className="size-4" aria-hidden />{t("view")}
            </a>
          )}
          {canEdit && (
            <Button type="submit" className="min-h-11 sm:min-h-9" disabled={busy || !valid || (!!post && !dirty)}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
            </Button>
          )}
        </>
      )} />
      {!canEdit && <p className="text-sm text-muted-foreground">{tp("readOnly")}</p>}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Group>
          <div className="space-y-1.5">
            <Label htmlFor="post-title">{t("title")}</Label>
            <Input id="post-title" value={form.title} maxLength={MAX.title} readOnly={off} required onChange={(e) => set({ title: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">{t("text")}</p>
            {!canEdit ? <div inert className="break-words rounded-lg border border-border p-3 text-sm"><RichText text={form.body} base={`/s/${handle}`} /></div>
              : <div inert={busy}><RichField id="post-body" label={t("text")} value={form.body} max={MAX.body} rows={18} canEdit plainLink className="max-h-[70vh] px-3.5 py-3 leading-relaxed" onChange={(value) => set({ body: value ?? "" })} /></div>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="post-excerpt">{t("excerpt")}</Label>
            <Textarea id="post-excerpt" rows={3} value={form.excerpt} maxLength={MAX.excerpt} readOnly={off} aria-describedby="post-excerpt-hint" onChange={(e) => set({ excerpt: e.target.value })} />
            <p id="post-excerpt-hint" className="text-xs text-muted-foreground">{t("excerptHint")}</p>
          </div>
        </Group>

        <div className="space-y-5 lg:row-span-2">
          <Group>
            <div className="space-y-2">
              <p className="text-sm font-medium">{t("visibility")}</p>
              <SegmentedControl aria-label={t("visibility")} value={form.publish} onValueChange={(publish) => set({ publish })}
                options={(["draft", "now", "at"] as const).map((value) => ({ value, label: t(value === "now" && live ? "publish.live" : `publish.${value}`), disabled: off }))} />
              {form.publish === "at" && (
                <div className="space-y-1.5">
                  <DatePicker time variant="field" className="sm:w-64 lg:w-full" label={t("publishAt")} value={form.at} disabled={off} invalid={!!form.at && !at}
                    onChange={(value) => set({ at: value })} aria-describedby="post-zone" />
                  <p id="post-zone" className="text-xs text-muted-foreground">{timeZone.replace(/_/g, " ")} ({timeZoneShortLabel(timeZone, locale)})</p>
                </div>
              )}
            </div>
          </Group>
          <Group>
            <div className="space-y-1.5">
              <Label htmlFor="post-picture">{t("picture")}</Label>
              {form.imageUrl && (
                // eslint-disable-next-line @next/next/no-img-element -- the shop's own picture
                <img src={form.imageUrl} alt="" className="aspect-[3/2] w-full max-w-sm lg:max-w-none rounded-lg border border-border object-cover" />
              )}
              <div className="flex flex-wrap gap-2">
                <Button id="post-picture" type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={off} onClick={() => setPicking(true)}>
                  <ImagePlus className="size-4" aria-hidden />{t(form.image ? "changePicture" : "choosePicture")}
                </Button>
                {form.image && <Button type="button" variant="ghost" className="min-h-11 sm:min-h-9" disabled={off} onClick={() => set({ image: null, imageUrl: null })}>{t("removePicture")}</Button>}
              </div>
            </div>
            {form.image && (
              <div className="space-y-1.5">
                <Label htmlFor="post-alt">{t("pictureAlt")}</Label>
                <Input id="post-alt" value={form.imageAlt} maxLength={MAX.imageAlt} readOnly={off} onChange={(e) => set({ imageAlt: e.target.value })} />
              </div>
            )}
          </Group>
          <Group>
            <div className="space-y-1.5">
              <Label htmlFor="post-author">{t("author")}</Label>
              <Input id="post-author" value={form.author} maxLength={MAX.author} readOnly={off} onChange={(e) => set({ author: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="post-tags">{t("tags")}</Label>
              <Input id="post-tags" value={form.tags} readOnly={off} aria-invalid={tagsBad} aria-describedby="post-tags-hint" onChange={(e) => set({ tags: e.target.value })} />
              <p id="post-tags-hint" className={`text-xs ${tagsBad ? "text-destructive" : "text-muted-foreground"}`}>{t("tagsHint", { max: MAX.tags, length: MAX.tag })}</p>
            </div>
            <PostProducts value={form.products} max={MAX.products} readOnly={off} onChange={(products) => set({ products })} />
          </Group>
        </div>

        <Group>
          <h2 className="text-base font-semibold">{t("listing")}</h2>
          <SearchListingFields value={form.listing} onChange={(listing) => set({ listing })} images={[]} readOnly={off}
            hint={t("listingHint")} addressHint={t("addressHint")} />
        </Group>
      </div>

      {canEdit && post && (
        <Button type="button" variant="ghost" className="min-h-11 text-destructive hover:text-destructive sm:min-h-9" disabled={busy} onClick={() => void remove()}>{t("delete")}</Button>
      )}

      <MediaPicker open={picking} onOpenChange={setPicking} initialKind="image" onPick={(media) => {
        if (media.kind !== "image") { toast.error(t("errors.image")); return; }
        set({ image: `media:${media.id}`, imageUrl: media.url });
      }} />
    </form>
  );
}

"use client";

/**
 * The comment trigger's post picker: the chosen Instagram account's posts and
 * reels (GET /api/instagram/accounts/{id}/media, agent and up), ticked to
 * listen on. Posts load when the picker opens, not on every render; "Load
 * more" reads the next page; reels carry a badge and an All / Posts / Reels
 * filter. A failure offers a retry and keeps the ids already chosen. Backlog 270 (IG_COMMENT_SELLING_ENABLED): a post can
 * also be chosen by pasting its link; only the server looks it up, among this account's posts. In a dialog (`paged`) it shows
 * one page of posts at a time, so that the posts never make the dialog scroll.
 */

import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronLeft, Clapperboard, Image as ImageIcon, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { loadInstagramStatus, useInstagramAccounts as useWorkspaceInstagramAccounts } from "@/components/instagram/use-instagram-accounts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useMatchMedia } from "@/hooks/use-match-media";
import { authFetch } from "@/lib/auth/client";
import { IG_TRIGGER_LIMITS } from "@/lib/flows/types";
import { cn } from "@/lib/utils";
import type { InstagramMedia } from "@/lib/instagram/graph";
import { postLinkCode } from "@/lib/instagram/post-link";

/** A connected Instagram account as the trigger editors list it (from GET /api/instagram/status). */
/** A connected account for the trigger pickers; `username` (without @) builds ref links. */
export interface PickerAccount { id: string; label: string; username?: string | null }

/** The workspace's live Instagram accounts; empty while Instagram is off or on failure. */
export function useInstagramAccounts(): PickerAccount[] {
  return useWorkspaceInstagramAccounts({ connectedOnly: true });
}

/**
 * Whether the Share-to-Story trigger is on for this deployment (INSTAGRAM_SHARE_TO_STORY_ENABLED, from
 * GET /api/instagram/status). False while loading and on failure, so the picker never offers a trigger
 * that cannot fire; a flow that already has it keeps showing it.
 */
export function useShareToStoryEnabled(): boolean {
  return useInstagramSwitch("shareToStoryEnabled") === true;
}

/**
 * Whether the shared-post trigger is on for this deployment (IG_SHARE_TRIGGER_ENABLED, v2.4-b, from
 * GET /api/instagram/status). False while loading and on failure, so the picker never offers a trigger
 * that cannot fire; a flow that already has it keeps showing it.
 */
export function useSharedPostTriggerEnabled(): boolean {
  return useInstagramSwitch("sharedPostTriggerEnabled") === true;
}

/**
 * Whether a comment trigger may keep its public reply for a refused DM (INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED, igp-c).
 * Null while loading and on failure, so the editor calls the choice inactive only when it is known to be.
 */
export function useBackupPublicReplyEnabled(): boolean | null {
  return useInstagramSwitch("backupPublicReplyEnabled");
}

/**
 * v2.4-d: whether a comment trigger may wait for a post with a caption code (IG_CAPTION_CODE_ENABLED). False while
 * loading, so the choice appears only once the switch is known to be on.
 */
export function useCaptionCodeEnabled(): boolean {
  return useInstagramSwitch("captionCodeEnabled") === true;
}

/** Backlog 254 and 270: opener card and skip, a post by its link, the line for the next posts (IG_COMMENT_SELLING_ENABLED). False while loading. */
export function useCommentSellingEnabled(): boolean {
  return useInstagramSwitch("commentSellingEnabled") === true;
}

/**
 * v2.4-c: whether a comment trigger may listen to any of the account's ads (IG_AD_COMMENTS_ENABLED).
 * Null while loading and on failure.
 */
export function useAdCommentsEnabled(): boolean | null {
  return useInstagramSwitch("adCommentsEnabled");
}

/**
 * v3.3-a: whether comment words may match in the new ways (IG_COMMENT_MATCH_V2_ENABLED): whole word, begins with, one
 * typing mistake, a second list, suggestions. Null while loading and on failure.
 */
export function useCommentMatchV2Enabled(): boolean | null {
  return useInstagramSwitch("commentMatchV2Enabled");
}

/** v3.3-a: whether public replies may have 5 wordings and the commenter's @username (IG_PUBLIC_REPLY_V2_ENABLED). Null while loading and on failure. */
export function usePublicReplyV2Enabled(): boolean | null {
  return useInstagramSwitch("publicReplyV2Enabled");
}

/** v3.3-b: whether a default reply may wait a number of days and leave story replies out (IG_DEFAULT_REPLY_V2_ENABLED). Null while loading and on failure. */
export function useDefaultReplyV2Enabled(): boolean | null {
  return useInstagramSwitch("defaultReplyV2Enabled");
}

/** v3.3-b: whether "Ask to follow" may remember followers and let people pass after some tries (IG_FOLLOW_GATE_V2_ENABLED). Null while loading and on failure. */
export function useFollowGateV2Enabled(): boolean | null {
  return useInstagramSwitch("followGateV2Enabled");
}

function useInstagramSwitch(
  name: "defaultReplyV2Enabled" | "followGateV2Enabled" | "commentMatchV2Enabled" | "publicReplyV2Enabled" | "shareToStoryEnabled" | "backupPublicReplyEnabled" | "adCommentsEnabled" | "captionCodeEnabled" | "commentSellingEnabled" | "sharedPostTriggerEnabled",
): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadInstagramStatus().then((body) => {
      const json = body as ({ enabled?: boolean } & Partial<Record<typeof name, boolean>>) | null;
      if (!cancelled && json) setEnabled(json.enabled === true && json[name] === true);
    });
    return () => {
      cancelled = true;
    };
  }, [name]);
  return enabled;
}

type Load = { state: "loading" } | { state: "failed" } | { state: "ready"; posts: InstagramMedia[]; next: string | null };
type Kind = "all" | "posts" | "reels";
const KINDS: Kind[] = ["all", "posts", "reels"];

/** One page of the account's posts and reels (`after`: the cursor of an earlier page), or null on failure. */
export async function loadPosts(accountId: string, after?: string | null, fetcher: typeof authFetch = authFetch):
  Promise<{ posts: InstagramMedia[]; next: string | null } | null> {
  try {
    const query = after ? `?after=${encodeURIComponent(after)}` : "";
    const res = await fetcher(`/api/instagram/accounts/${encodeURIComponent(accountId)}/media${query}`, { cache: "no-store" });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { posts?: InstagramMedia[]; next?: unknown } | null;
    if (!Array.isArray(json?.posts)) return null;
    return { posts: json.posts, next: typeof json.next === "string" ? json.next : null };
  } catch {
    return null;
  }
}

/** Adds a later page to the loaded posts; a post on both pages (published in between) is kept once. */
export function mergePostPages(loaded: InstagramMedia[], page: InstagramMedia[]): InstagramMedia[] {
  const seen = new Set(loaded.map((p) => p.id));
  return [...loaded, ...page.filter((p) => !seen.has(p.id))];
}

export type LinkProblem = "postLinkBad" | "postLinkMissing" | "postLinkOld" | "postsLoadFailed" | "suggestWait" | "postsFull";

/** Backlog 270: the account's post a pasted link names, or the text that says why there is none. */
export async function findPostByLink(accountId: string, link: string, fetcher: typeof authFetch = authFetch): Promise<InstagramMedia | LinkProblem> {
  if (!postLinkCode(link)) return "postLinkBad";
  try {
    const res = await fetcher(`/api/instagram/accounts/${encodeURIComponent(accountId)}/media?link=${encodeURIComponent(link.trim())}`, { cache: "no-store" });
    if (res.status === 429) return "suggestWait";
    if (!res.ok) return "postsLoadFailed";
    const json = (await res.json()) as { post?: InstagramMedia | null; reason?: string };
    return json.post ?? (json.reason === "too_old" ? "postLinkOld" : "postLinkMissing");
  } catch {
    return "postsLoadFailed";
  }
}

function PostLinkField({ accountId, max, onFound }: {
  accountId: string; max: number;
  /** Adds the post; the text that says why not, when it could not. */
  onFound: (post: InstagramMedia) => LinkProblem | null;
}) {
  const t = useTranslations("Flows.triggers.igComment");
  const id = useId();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<LinkProblem | null>(null);
  // The answer takes seconds: the parent's state may have moved on by then, or this account's picker may be gone.
  const latest = useRef<typeof onFound | null>(null);
  useEffect(() => { latest.current = onFound; return () => { latest.current = null; }; });
  const add = async () => {
    if (busy || !link.trim()) return;
    setBusy(true);
    setProblem(null);
    const found = await findPostByLink(accountId, link);
    if (!latest.current) return;
    setBusy(false);
    if (typeof found === "string") return setProblem(found);
    // What was typed stays while the post is not added.
    const refused = latest.current(found);
    if (refused) setProblem(refused); else setLink("");
  };
  return (
    <div>
      <label htmlFor={id} className="text-muted-foreground mb-1 block text-xs">{t("postLink")}</label>
      <div className="flex gap-2">
        <Input id={id} type="text" inputMode="url" autoComplete="off" value={link} placeholder="https://www.instagram.com/p/…" className="min-w-0 flex-1"
          aria-invalid={problem !== null} aria-describedby={problem ? `${id}-problem` : undefined}
          onChange={(e) => { setLink(e.target.value); setProblem(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void add(); } }} />
        <Button type="button" variant="outline" disabled={busy || !link.trim()} onClick={() => void add()}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t("postLinkAdd")}
        </Button>
      </div>
      {problem && <p id={`${id}-problem`} className="text-destructive mt-1 text-xs" role="alert">{t(problem, { max })}</p>}
    </div>
  );
}

/** `onLoaded` hands every loaded post to the parent (the quick-automation preview shows the chosen one). */
export function IgPostPicker({ accountId, selected, onToggle, onLoaded, max = IG_TRIGGER_LIMITS.mediaIds, paged = false, only }: {
  accountId: string;
  selected: string[];
  onToggle: (mediaId: string) => void;
  onLoaded?: (posts: InstagramMedia[]) => void;
  /** The most posts the parent takes. */
  max?: number;
  /** In a dialog: one page of posts at a time, and "Load more" shows the next one in its place. */
  paged?: boolean;
  /** Only these posts can be chosen. */
  only?: readonly string[];
}) {
  const t = useTranslations("Flows.triggers.igComment");
  // The parent keys this picker by account, so a new account starts over at "loading".
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [kind, setKind] = useState<Kind>("all");
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const byLink = useCommentSellingEnabled() && !only;
  const tPages = useTranslations("InstagramPosts.pages");
  const wide = useMatchMedia("(min-width: 640px)"), tall = useMatchMedia("(min-height: 840px)");
  const size = paged ? (wide ? 4 : 3) * (tall ? 2 : 1) : Infinity;
  const [pageAt, setPageAt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void loadPosts(accountId).then((page) => {
      if (cancelled) return;
      setLoad(page ? { state: "ready", posts: page.posts, next: page.next } : { state: "failed" });
      if (page) onLoaded?.(page.posts);
    });
    return () => {
      cancelled = true;
    };
    // onLoaded only reports; refetching whenever the parent re-renders would cost an Instagram call each time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, attempt]);
  const retry = () => {
    setLoad({ state: "loading" });
    setAttempt((n) => n + 1);
  };
  const loadMore = async () => {
    if (load.state !== "ready" || !load.next) return;
    setMore("loading");
    const page = await loadPosts(accountId, load.next);
    if (!page) {
      setMore("failed");
      return;
    }
    const posts = mergePostPages(load.posts, page.posts);
    setLoad({ state: "ready", posts, next: page.next });
    setMore("idle");
    onLoaded?.(posts);
    // A page that was not full is filled first.
    if (paged && items.length % size === 0) setPageAt(at + 1);
  };

  if (load.state === "loading") {
    return <p className="text-muted-foreground flex items-center gap-2 text-xs"><Loader2 className="size-3.5 animate-spin" />{t("loadingPosts")}</p>;
  }
  if (load.state === "failed") {
    return (
      <div className="flex items-center gap-2 text-xs">
        <span className="text-destructive">{t("postsLoadFailed")}</span>
        <Button type="button" variant="outline" size="sm" onClick={retry}>{t("retry")}</Button>
      </div>
    );
  }
  // Chosen posts that are no longer among the loaded ones stay listed by id, so they can be removed.
  const known = new Set(load.posts.map((p) => p.id));
  const older = (only ?? selected).filter((id) => !known.has(id));
  if (load.posts.length === 0 && older.length === 0) return <p className="text-muted-foreground text-xs">{t("noPosts")}</p>;
  const shown = load.posts.filter((p) => (only ? only.includes(p.id) : kind === "all" || (kind === "reels") === p.isReel));
  const items: (InstagramMedia | string)[] = paged ? [...older, ...shown] : [...shown, ...older];
  const at = paged ? Math.min(pageAt, Math.max(0, Math.ceil(items.length / size) - 1)) : 0;
  const visible = paged ? items.slice(at * size, (at + 1) * size) : items;
  const nextPage = paged && (at + 1) * size < items.length;
  const addByLink = (post: InstagramMedia): LinkProblem | null => {
    const isNew = !selected.includes(post.id);
    if (isNew && selected.length >= max) return "postsFull";
    // Shown with its picture, also an older post that "Load more" has not reached, and never hidden by the filter.
    const posts = mergePostPages(load.posts, [post]);
    setLoad({ ...load, posts });
    setKind("all");
    if (paged) setPageAt(Math.floor((older.filter((id) => id !== post.id).length + posts.findIndex((p) => p.id === post.id)) / size));
    onLoaded?.(posts);
    if (isNew) onToggle(post.id);
    return null;
  };
  return (
    <div className={cn("space-y-2", only && "pt-1")}>
      {byLink && <PostLinkField accountId={accountId} max={max} onFound={addByLink} />}
      {!only && <div role="radiogroup" aria-label={t("filterLabel")} className="flex gap-1">
        {KINDS.map((k) => (
          <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => { setKind(k); setPageAt(0); }}
            className={cn("rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
              kind === k ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:bg-muted hover:text-foreground")}>
            {t(`filter.${k}`)}
          </button>
        ))}
      </div>}
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4" role="group" aria-label={t("choosePosts")}>
        {visible.map((post) => {
          // Chosen, but not among the loaded posts.
          if (typeof post === "string") {
            const on = selected.includes(post);
            return (
              <button key={post} type="button" aria-pressed={on} onClick={() => onToggle(post)}
                className={cn("bg-muted relative flex aspect-square items-center justify-center rounded-md border p-1 font-mono text-[10px]",
                  on ? "border-primary ring-primary ring-2" : "border-border hover:border-primary/50")}>
                {post}
              </button>
            );
          }
          const on = selected.includes(post.id);
          const caption = post.caption?.trim() || t("untitledPost");
          return (
            <button key={post.id} type="button" aria-pressed={on} title={caption}
              aria-label={post.isReel ? `${t("reel")}: ${caption}` : caption} onClick={() => onToggle(post.id)}
              className={cn("relative aspect-square overflow-hidden rounded-md border text-left",
                on ? "border-primary ring-primary ring-2" : "border-border hover:border-primary/50")}>
              {post.previewUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- Instagram CDN URLs; next/image would need every CDN host configured.
                <img src={post.previewUrl} alt="" className="h-full w-full object-cover" referrerPolicy="no-referrer" />
              ) : (
                <span className="bg-muted text-muted-foreground flex h-full w-full items-center justify-center"><ImageIcon className="size-5" /></span>
              )}
              {post.isReel && (
                <span className="absolute top-1 left-1 flex items-center gap-0.5 rounded bg-black/60 px-1 py-0.5 text-[9px] font-semibold text-white">
                  <Clapperboard className="size-2.5" aria-hidden />{t("reel")}
                </span>
              )}
              <span className="absolute inset-x-0 bottom-0 truncate bg-black/55 px-1.5 py-0.5 text-[10px] text-white">{caption}</span>
              {on && <span className="bg-primary text-primary-foreground absolute top-1 right-1 rounded-full p-0.5"><Check className="size-3" /></span>}
            </button>
          );
        })}
      </div>
      {shown.length === 0 && !only && <p className="text-muted-foreground text-xs">{t(kind === "reels" ? "noReels" : "noPosts")}</p>}
      {(nextPage || at > 0 || (load.next && !only) || (paged && selected.length > 0)) && (
        <div className="flex items-center gap-2">
          {at > 0 && (
            <Button type="button" variant="outline" size="icon-sm" aria-label={tPages("previous")} onClick={() => setPageAt(at - 1)}>
              <ChevronLeft className="size-3.5 rtl:-scale-x-100" aria-hidden />
            </Button>
          )}
          {(nextPage || (load.next && !only)) && <Button type="button" variant="outline" size="sm" disabled={more === "loading"} onClick={() => { if (nextPage) setPageAt(at + 1); else void loadMore(); }}>
            {more === "loading" ? <><Loader2 className="size-3.5 animate-spin" />{t("loadingPosts")}</> : t("loadMore")}
          </Button>}
          {more === "failed" && <span className="text-destructive text-xs" role="alert">{t("postsLoadFailed")}</span>}
          {paged && selected.length > 0 && <span className="text-muted-foreground ms-auto text-xs" role="status">{t("postsChosen", { count: selected.length })}</span>}
        </div>
      )}
    </div>
  );
}

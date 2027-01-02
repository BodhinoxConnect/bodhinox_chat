"use client";

/**
 * "Run on recent comments" (v2.4-a, IG_COMMENT_CATCHUP_ENABLED): runs a live comment automation again on the last
 * 7 days of comments of 1-10 posts. Three steps:
 *   1. pick the account (only when the automation listens on several) and the posts;
 *   2. the preview: how many comments will get the reply, 5 examples and why the others are left out; the run
 *      sends exactly those comments (DM only, unless "also post the public reply" is ticked);
 *   3. the newest runs with their outcomes, polled every 5 seconds while one is queued or running (2 minutes at most).
 * The examples come from Meta with the preview and are never stored. Errors are shown as toasts (a member gets the
 * server's 403 there: there is no client role check).
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { IgPostPicker, useInstagramAccounts } from "@/components/flows/triggers/ig-post-picker";
import { loadInstagramStatus } from "@/components/instagram/use-instagram-accounts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import type { NextPostView } from "@/lib/instagram/next-posts";

export interface CatchupTrigger { instagram_account_id?: string; post_scope?: string; media_ids?: string[]; resolved_media_id?: string; next_after?: string }

interface Skipped { window: number; handled: number; own: number; notMatching: number; overCap: number }
export interface CatchupPreviewView {
  runId: string; total: number; publicReply: boolean; expiresAt: string;
  sample: { username: string | null; text: string; timestamp: string | null }[];
  skipped: Skipped;
}
export interface CatchupRunView {
  id: string; status: "preview" | "queued" | "running" | "done" | "failed" | "cancelled"; createdAt: string; finishedAt: string | null;
  total: number; queuedCount: number; skippedAtRun: number; errorCode: string | null; replies: Record<string, number>;
}

const MAX_POSTS = 10;
const POLL_MS = 5_000;
const POLL_FOR_MS = 120_000;
const STATUS_KEY = {
  preview: "statusPreview", queued: "statusQueued", running: "statusRunning", done: "statusDone", failed: "statusFailed", cancelled: "statusCancelled",
} as const;

/** The posts the triggers name (specific posts and a resolved "next post"), for the first selection. */
export function triggerPosts(triggers: readonly CatchupTrigger[], accountId: string | null): string[] {
  const posts = triggers.filter((t) => !t.instagram_account_id || t.instagram_account_id === accountId).flatMap((t) => [
    ...(t.post_scope === "specific" && Array.isArray(t.media_ids) ? t.media_ids : []),
    ...(t.post_scope === "next" && t.resolved_media_id ? [t.resolved_media_id] : []),
  ]);
  return [...new Set(posts)].slice(0, MAX_POSTS);
}

/** Backlog 270: a "next post" trigger that has its post runs on that post, on its account (as comment-catchup.ts does). */
export function withNextPosts(triggers: readonly CatchupTrigger[], views: readonly NextPostView[]): CatchupTrigger[] {
  return triggers.map((t) => {
    const post = t.post_scope === "next" && !t.resolved_media_id ? views.find((v) => Date.parse(v.nextAfter) === Date.parse(t.next_after ?? ""))?.post : null;
    return post?.instagramAccountId && (t.instagram_account_id ?? post.instagramAccountId) === post.instagramAccountId
      ? { ...t, post_scope: "specific", media_ids: [post.mediaId], instagram_account_id: post.instagramAccountId } : t;
  });
}

/** The only posts these triggers can run on, for one account; undefined when they take any post or their posts are not known here. */
export function onlyPosts(triggers: readonly CatchupTrigger[], accountId: string | null): string[] | undefined {
  const listening = triggers.filter((t) => !t.instagram_account_id || t.instagram_account_id === accountId);
  const known = listening.every((t) => t.post_scope === "specific" || t.post_scope === "next" || t.post_scope === "ad");
  const posts = [...new Set(listening.flatMap((t) => (t.post_scope === "specific" ? t.media_ids ?? [] : t.post_scope === "next" && t.resolved_media_id ? [t.resolved_media_id] : [])))];
  return known && posts.length ? posts : undefined;
}

/** The chosen posts once it is known which ones the triggers can run on: one they cannot run on is not shown, so it does not stay chosen. */
export function postsToKeep(chosen: readonly string[], triggers: readonly CatchupTrigger[], accountId: string | null): string[] {
  const only = onlyPosts(triggers, accountId), kept = chosen.filter((id) => !only || only.includes(id));
  return kept.length ? kept : triggerPosts(triggers, accountId);
}

const NO_VIEWS: NextPostView[] = [];

export function CommentCatchupDialog({ flowId, triggers: given, open, onOpenChange }: {
  flowId: string;
  triggers: readonly CatchupTrigger[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("Flows.catchup");
  const tApi = useTranslations("Api.instagram");
  const tPosts = useTranslations("Flows.triggers.igComment");
  const accounts = useInstagramAccounts();
  const [views, setViews] = useState(NO_VIEWS);
  const triggers = useMemo(() => withNextPosts(given, views), [given, views]);
  const named = useMemo(() => [...new Set(triggers.map((tr) => tr.instagram_account_id ?? null))], [triggers]);
  const fixedAccount = named.length === 1 && named[0] ? named[0] : null;
  const choices = useMemo(() => accounts.filter((a) => named.includes(null) || named.includes(a.id)), [accounts, named]);
  const [accountId, setAccountId] = useState<string | null>(fixedAccount);
  const account = fixedAccount ?? accountId ?? (choices.length === 1 ? choices[0].id : null);
  const [posts, setPosts] = useState<string[]>(() => triggerPosts(triggers, fixedAccount));
  const [publicReply, setPublicReply] = useState(false);
  const [step, setStep] = useState<"pick" | "preview" | "results">("pick");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<CatchupPreviewView | null>(null);
  const [expired, setExpired] = useState(false);
  const [runs, setRuns] = useState<CatchupRunView[]>([]);

  const fail = useCallback(async (res: Response) => {
    const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (json.error === "catchup_expired") setExpired(true);
    const known = json.error && tApi.has(json.error) ? tApi(json.error) : null;
    toast.error(known ?? json.message ?? t("failed"));
  }, [t, tApi]);

  const loadRuns = useCallback(async (): Promise<CatchupRunView[] | null> => {
    const res = await authFetch(`/api/instagram/flows/${flowId}/comment-catchup`).catch(() => null);
    if (!res?.ok) return null;
    const json = (await res.json().catch(() => ({}))) as { runs?: CatchupRunView[] };
    setRuns(json.runs ?? []);
    return json.runs ?? [];
  }, [flowId]);

  useEffect(() => {
    if (!open) return;
    setStep("pick"); setPreview(null); setExpired(false); setPublicReply(false);
    setPosts(triggerPosts(triggers, fixedAccount ?? accountId));
    void loadRuns();
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The post a "next post" trigger got in the line: chosen by itself, unless something was chosen meanwhile.
  // Until then the server would refuse any choice, so nothing can be checked; without an answer (switched off, an error) the server decides.
  const askLine = open && given.some((tr) => tr.post_scope === "next" && !tr.resolved_media_id);
  const [lineSettled, setLineSettled] = useState(false);
  useEffect(() => {
    if (!askLine) return;
    let cancelled = false;
    loadInstagramStatus()
      .then((status) => {
        const on = status as { enabled?: boolean; commentSellingEnabled?: boolean } | null;
        return on?.enabled === true && on.commentSellingEnabled === true && !cancelled
          ? authFetch(`/api/instagram/flows/${encodeURIComponent(flowId)}/next-post`, { cache: "no-store" }) : null;
      })
      .then((res) => (res?.ok ? res.json() : null))
      .then((json: { triggers?: NextPostView[] } | null) => {
        if (cancelled || !Array.isArray(json?.triggers)) return;
        setViews(json.triggers);
      })
      .catch(() => undefined)
      .finally(() => { if (!cancelled) setLineSettled(true); });
    return () => { cancelled = true; setLineSettled(false); };
    // Asked once each time the dialog opens.
  }, [askLine, flowId]);
  useEffect(() => {
    if (views === NO_VIEWS) return;
    // The line's post may be on another account than the one chosen meanwhile: posts of that one are not shown any more.
    const moved = fixedAccount !== null && accountId !== null && accountId !== fixedAccount;
    if (moved) setAccountId(fixedAccount);
    setPosts((list) => postsToKeep(moved ? [] : list, triggers, account));
    // Once for each answer of the line.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [views]);

  // Step 3: poll while a run is queued or running, for two minutes at most.
  useEffect(() => {
    if (!open || step !== "results") return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - startedAt > POLL_FOR_MS) return clearInterval(timer);
      void loadRuns().then((list) => {
        if (list && !list.some((r) => r.status === "queued" || r.status === "running")) clearInterval(timer);
      });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [open, step, loadRuns]);

  const check = async () => {
    setBusy(true);
    setExpired(false);
    try {
      const body = { ...(fixedAccount ? {} : account ? { instagram_account_id: account } : {}), ...(posts.length ? { media_ids: posts } : {}),
        public_reply: publicReply };
      const res = await authFetch(`/api/instagram/flows/${flowId}/comment-catchup`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) return void await fail(res);
      setPreview((await res.json()) as CatchupPreviewView);
      setStep("preview");
    } catch {
      toast.error(t("failed"));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const res = await authFetch(`/api/instagram/flows/${flowId}/comment-catchup/${preview.runId}/start`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!res.ok) return void await fail(res);
      toast.success(t("queued"));
      setStep("results");
      void loadRuns();
    } catch {
      toast.error(t("failed"));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (mediaId: string) => setPosts((list) => (list.includes(mediaId)
    ? list.filter((id) => id !== mediaId) : list.length >= MAX_POSTS ? list : [...list, mediaId]));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>

        {step === "pick" && (
          <div className="flex flex-col gap-3">
            {!fixedAccount && choices.length > 1 && (
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">{t("pickAccount")}</span>
                <Select value={account ?? undefined} onValueChange={(value) => { setAccountId(value); setPosts(triggerPosts(triggers, value)); }}>
                  <SelectTrigger><SelectValue placeholder={t("pickAccount")} /></SelectTrigger>
                  <SelectContent>{choices.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}</SelectContent>
                </Select>
              </label>
            )}
            <div className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t("pickPosts")}</span>
              <span className="text-xs text-muted-foreground">{account ? t("pickPostsHint") : tPosts("chooseAccountFirst")}</span>
              {account && <IgPostPicker key={account} accountId={account} selected={posts} onToggle={toggle} max={MAX_POSTS} paged only={onlyPosts(triggers, account)} />}
            </div>
            <label className="flex items-start gap-2 text-sm">
              <Checkbox checked={publicReply} onCheckedChange={(value) => setPublicReply(value === true)} aria-label={t("publicReply")} />
              <span className="flex flex-col">
                <span>{t("publicReply")}</span>
                <span className="text-xs text-muted-foreground">{t("publicReplyHint")}</span>
              </span>
            </label>
          </div>
        )}

        {step === "preview" && preview && (
          <CatchupPreviewPanel preview={preview} expired={expired} />
        )}

        {step === "results" && <CatchupRunsPanel runs={runs} />}

        <DialogFooter>
          {step === "pick" && (
            <Button onClick={() => void check()} disabled={busy || !account || posts.length === 0 || (askLine && !lineSettled)}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}{busy ? t("checking") : t("check")}
            </Button>
          )}
          {step === "preview" && preview && (
            <CatchupPreviewActions total={preview.total} expired={expired} busy={busy}
              onBack={() => setStep("pick")} onCheckAgain={() => void check()} onRun={() => void run()} />
          )}
          {step === "results" && <Button onClick={() => onOpenChange(false)}>{t("close")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Whether the automation menu offers "Run on recent comments": the deployment switch (the workspace flag), an
 * Instagram automation that is live, and at least one comment trigger.
 */
export function showCommentCatchup(input: { commentCatchup?: true; section: string | null | undefined; status: string;
  triggerTypes: readonly string[] }): boolean {
  return input.commentCatchup === true && input.section === "instagram" && input.status === "active" && input.triggerTypes.includes("ig_comment");
}

/** Step 2's buttons: Back, then Run (disabled with nothing to send) or, once the preview expired, Check again. */
export function CatchupPreviewActions({ total, expired, busy, onBack, onCheckAgain, onRun }: {
  total: number; expired: boolean; busy: boolean; onBack: () => void; onCheckAgain: () => void; onRun: () => void;
}) {
  const t = useTranslations("Flows.catchup");
  return (
    <>
      <Button variant="outline" onClick={onBack} disabled={busy}>{t("back")}</Button>
      {expired ? (
        <Button onClick={onCheckAgain} disabled={busy}>{t("checkAgain")}</Button>
      ) : (
        <Button onClick={onRun} disabled={busy || total === 0}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}{t("run", { count: total })}
        </Button>
      )}
    </>
  );
}

/** Step 2: the count, the examples and the skipped reasons. */
export function CatchupPreviewPanel({ preview, expired }: { preview: CatchupPreviewView; expired: boolean }) {
  const t = useTranslations("Flows.catchup");
  const skipped: [keyof Skipped, Parameters<typeof t>[0]][] = [
    ["window", "skippedWindow"], ["handled", "skippedHandled"], ["own", "skippedOwn"], ["notMatching", "skippedNotMatching"], ["overCap", "skippedOverCap"],
  ];
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="font-medium" data-testid="catchup-count">{t("previewCount", { count: preview.total })}</p>
      {preview.sample.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t("sampleTitle")}</span>
          <ul className="flex flex-col gap-1">
            {preview.sample.map((s, i) => (
              <li key={i} className="rounded-md bg-muted px-2 py-1">
                <span className="font-medium">{s.username ? `@${s.username}` : ""}</span>{" "}
                <span className="break-words">{s.text}</span>
                {s.timestamp && <span className="ml-1 text-xs text-muted-foreground">{new Date(s.timestamp).toLocaleString()}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        {skipped.filter(([key]) => preview.skipped[key] > 0).map(([key, label]) => (
          <li key={key}>{t(label, { count: preview.skipped[key] })}</li>
        ))}
      </ul>
      {preview.total === 0 && <p className="text-xs text-muted-foreground">{t("noComments")}</p>}
      <p className="text-xs text-muted-foreground">{t("onceNote")}</p>
      {expired && <p className="text-xs text-destructive">{t("expired")}</p>}
    </div>
  );
}

/** Step 3: the newest runs and their reply outcomes. */
export function CatchupRunsPanel({ runs }: { runs: CatchupRunView[] }) {
  const t = useTranslations("Flows.catchup");
  if (!runs.length) return <p className="text-sm text-muted-foreground">{t("noRuns")}</p>;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{t("resultsTitle")}</span>
      <ul className="flex flex-col gap-1.5">
        {runs.map((r) => (
          <li key={r.id} className="flex flex-col gap-0.5 rounded-md border px-2 py-1.5">
            <span className="flex items-center gap-2">
              <span className="font-medium">{t(STATUS_KEY[r.status])}</span>
              <span className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</span>
              {(r.status === "queued" || r.status === "running") && <Loader2 className="h-3 w-3 animate-spin" />}
            </span>
            <span className="text-xs text-muted-foreground">
              {[t("total", { count: r.total }),
                r.replies.sent ? t("sent", { count: r.replies.sent }) : null,
                r.replies.open_chat ? t("openChat", { count: r.replies.open_chat }) : null,
                r.replies.expired ? t("expiredReplies", { count: r.replies.expired }) : null,
                r.replies.rejected ? t("rejected", { count: r.replies.rejected }) : null,
                r.replies.unknown ? t("unknown", { count: r.replies.unknown }) : null,
                r.skippedAtRun ? t("skippedAtRun", { count: r.skippedAtRun }) : null].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

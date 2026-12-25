"use client";

/**
 * The builder's named drafts and preview links ("..." in the top bar). A named draft is a parked copy of the design: the owner saves the
 * draft they work on under a name and opens it again later. A preview link shows a draft, or a named one, to someone without an account
 * until it ends. Neither changes the live shop; the rules are in shop-drafts.ts. Agents look, admins change.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Copy, Ellipsis, ExternalLink, Files, Link2, Loader2, Pencil, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { DraftsView } from "@/lib/commerce/shop-drafts";
import { useBuilder } from "./builder-context";
import { PanelHeader } from "./builder-panels";

const DRAFTS_API = "/api/commerce/store-site/drafts";
/** As in shop-drafts.ts, which only runs on the server. */
const NAME_LENGTH = 60;
const DAYS = ["1", "7", "30"] as const;

/** What a store route holds, and a way to change it. A refusal is shown in the server's own words. */
export function useStoreList<T>(url: string) {
  const t = useTranslations("Commerce.storeDrafts");
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const running = useRef(false);
  useEffect(() => {
    let off = false;
    authFetch(url, { cache: "no-store" })
      .then(async (res) => { if (!res.ok) throw new Error(String(res.status)); return (await res.json()) as T; })
      .then((next) => { if (!off) { setData(next); setFailed(false); } })
      .catch(() => { if (!off) setFailed(true); });
    return () => { off = true; };
  }, [url, attempt]);
  const reload = useCallback(() => { setFailed(false); setAttempt((n) => n + 1); }, []);
  const send = useCallback(async (body: Record<string, unknown>): Promise<T | null> => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    try {
      const res = await authFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const answer = (await res.json().catch(() => null)) as (T & { error?: unknown }) | null;
      if (!res.ok || !answer) { toast.error(typeof answer?.error === "string" ? answer.error : t("failed")); return null; }
      setData(answer);
      return answer;
    } catch {
      toast.error(t("failed"));
      return null;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [t, url]);
  return { data, failed, busy, reload, send };
}

/** The body of a panel that waits for its list. */
export function PanelBody({ ready, failed, onRetry, children }: { ready: boolean; failed: boolean; onRetry: () => void; children: ReactNode }) {
  const t = useTranslations("Commerce.storeDrafts");
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      {ready ? children : failed ? <InlineError message={t("loadError")} onRetry={onRetry} />
        : <Loader2 className="mx-auto mt-6 size-5 animate-spin text-muted-foreground" aria-label={t("loading")} />}
    </div>
  );
}

/** One name to type. `onSave` says whether it was kept; the window stays open when it was not. */
export function NameDialog({ title, initial = "", action, optional = false, onSave, onClose }: {
  title: string; initial?: string; action: string; /** An empty name takes the name away. */ optional?: boolean; onSave: (name: string) => Promise<boolean>; onClose: () => void;
}) {
  const t = useTranslations("Commerce.storeDrafts");
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || (!optional && !name.trim())) return;
    setBusy(true);
    if (await onSave(name.trim())) onClose();
    else setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="sm:max-w-sm">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="design-name">{t("name")}</Label>
            <Input id="design-name" autoFocus value={name} maxLength={NAME_LENGTH} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
            <Button type="submit" disabled={busy || (!optional && !name.trim())}>{busy && <Loader2 className="animate-spin" />}{action}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Naming = { kind: "save" } | { kind: "rename" | "duplicate"; id: string; name: string };

export function DraftsPanel() {
  const t = useTranslations("Commerce.storeDrafts");
  const te = useTranslations("Commerce.storeEditor");
  const { canEdit, view, dirty, busy: working, settle, reopen, setWorkspace } = useBuilder();
  const { formatDate: format } = useWorkspaceTime();
  const confirm = useConfirm();
  const { data, failed, busy, reload, send } = useStoreList<DraftsView>(DRAFTS_API);
  const [naming, setNaming] = useState<Naming | null>(null);
  const off = busy || !!working;

  const onDraft = async (body: Record<string, unknown>) => {
    const version = await settle();
    return version === null ? null : send({ ...body, expectedDraftVersion: version, account: view.accountId });
  };
  const open = async (id: string, name: string) => {
    if ((view.hasDraft || dirty) && !(await confirm({ title: t("openTitle", { name }), body: t("openBody"), confirmLabel: t("open"), destructive: true }))) return;
    if (await onDraft({ action: "load", id })) await reopen(t("opened", { name }));
  };
  const replace = async (id: string, name: string) => {
    if (!(await confirm({ title: t("replaceTitle", { name }), body: t("replaceBody"), confirmLabel: t("replace"), destructive: true }))) return;
    if (await onDraft({ action: "save", id, name })) toast.success(t("saved", { name }));
  };
  const remove = async (id: string, name: string) => {
    if (!(await confirm({ title: t("deleteTitle", { name }), body: t("deleteBody"), confirmLabel: t("delete"), destructive: true }))) return;
    if (await send({ action: "delete", id })) toast.success(t("deleted", { name }));
  };
  const keepName = async (name: string): Promise<boolean> => {
    if (!naming) return true;
    const done = naming.kind === "save" ? await onDraft({ action: "save", name }) : await send({ action: naming.kind, id: naming.id, name });
    if (done) toast.success(t(naming.kind === "rename" ? "renamed" : "saved", { name }));
    return !!done;
  };

  return (
    <>
      <PanelHeader title={t("drafts")} hint={t("draftsHint")} onBack={() => setWorkspace("sections")} backLabel={te("backToSections")} />
      <PanelBody ready={!!data} failed={failed} onRetry={reload}>
        {canEdit && <Button type="button" variant="outline" className="w-full" disabled={off} onClick={() => setNaming({ kind: "save" })}><Files />{t("saveAs")}</Button>}
        {data?.drafts.length === 0 ? <EmptyState icon={Files} title={t("noDrafts")} body={t("noDraftsBody")} /> : (
          <ul className="mt-2 divide-y divide-border">
            {data?.drafts.map((d) => (
              <li key={d.id} className="flex items-center gap-2 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{d.name}</p>
                  <p className="text-xs text-muted-foreground">{format(d.updatedAt)}{d.createdBy ? `, ${d.createdBy}` : ""}</p>
                </div>
                {canEdit && (
                  <>
                    <Button type="button" size="sm" variant="outline" disabled={off} onClick={() => void open(d.id, d.name)}>{t("open")}</Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button type="button" size="icon-sm" variant="ghost" disabled={off} aria-label={t("moreFor", { name: d.name })} />}><Ellipsis /></DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-56">
                        <DropdownMenuItem onClick={() => void replace(d.id, d.name)}><Files />{t("replaceWith")}</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setNaming({ kind: "rename", id: d.id, name: d.name })}><Pencil />{t("rename")}</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setNaming({ kind: "duplicate", id: d.id, name: t("copyOf", { name: d.name }).slice(0, NAME_LENGTH) })}><Copy />{t("duplicate")}</DropdownMenuItem>
                        <DropdownMenuItem variant="destructive" onClick={() => void remove(d.id, d.name)}><Trash2 />{t("delete")}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
      {naming && <NameDialog title={t(`${naming.kind}Name`)} initial={naming.kind === "save" ? "" : naming.name} action={t(naming.kind === "rename" ? "rename" : "save")} onSave={keepName} onClose={() => setNaming(null)} />}
    </>
  );
}

/** Preview links: what a link shows, how long it works, and the ones that work now. */
export function SharePanel() {
  const t = useTranslations("Commerce.storeDrafts");
  const te = useTranslations("Commerce.storeEditor");
  const { canEdit, busy: working, settle, setWorkspace } = useBuilder();
  const { formatDate: format } = useWorkspaceTime();
  const confirm = useConfirm();
  const { data, failed, busy, reload, send } = useStoreList<DraftsView>(DRAFTS_API);
  const [draftId, setDraftId] = useState("");
  const [days, setDays] = useState<(typeof DAYS)[number]>("7");
  const [label, setLabel] = useState("");

  const copy = async (url: string, done = t("linkCopied")) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(done);
    } catch {
      toast.error(t("copyFailed"));
    }
  };
  const create = async () => {
    // The link shows the draft as it is on the server.
    if (!draftId && (await settle()) === null) return;
    const done = await send({ action: "link", draftId: draftId || null, days: Number(days), label });
    if (!done) return;
    setLabel("");
    if (done.links[0]?.url) await copy(done.links[0].url, t("linkMade"));
  };
  const remove = async (id: string) => {
    if (!(await confirm({ title: t("unlinkTitle"), body: t("unlinkBody"), confirmLabel: t("unlink"), destructive: true }))) return;
    if (await send({ action: "unlink", id })) toast.success(t("unlinked"));
  };

  return (
    <>
      <PanelHeader title={t("share")} hint={t("shareHint")} onBack={() => setWorkspace("sections")} backLabel={te("backToSections")} />
      <PanelBody ready={!!data} failed={failed} onRetry={reload}>
        {canEdit && (
          <div className="space-y-4 border-b border-border pb-5">
            <div className="space-y-1.5">
              <Label htmlFor="share-draft">{t("shows")}</Label>
              <OptionSelect id="share-draft" value={draftId} onValueChange={setDraftId} disabled={busy}
                options={[{ value: "", label: t("workingDraft") }, ...(data?.drafts ?? []).map((d) => ({ value: d.id, label: d.name }))]} />
              <p className="text-xs text-muted-foreground">{t(draftId ? "showsNamed" : "showsWorking")}</p>
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{t("worksFor")}</p>
              <SegmentedControl aria-label={t("worksFor")} value={days} onValueChange={setDays} options={DAYS.map((value) => ({ value, label: t("days", { count: Number(value) }) }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="share-label">{t("forWhom")}</Label>
              <Input id="share-label" value={label} maxLength={NAME_LENGTH} disabled={busy} placeholder={t("forWhomPlaceholder")} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <Button type="button" className="w-full" disabled={busy || !!working} onClick={() => void create()}>{busy ? <Loader2 className="animate-spin" /> : <Link2 />}{t("makeLink")}</Button>
          </div>
        )}
        {data?.links.length === 0 ? <EmptyState icon={Link2} title={t("noLinks")} body={t("noLinksBody")} /> : (
          <ul className="divide-y divide-border">
            {data?.links.map((l) => (
              <li key={l.id} className="py-3">
                <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{l.label ?? l.draftName ?? t("workingDraft")}</p>
                <p className="text-xs text-muted-foreground">{l.label && `${l.draftName ?? t("workingDraft")}. `}{t("endsOn", { date: format(l.expiresAt) })}</p>
                {l.url && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => void copy(l.url!)}><Copy />{t("copyLink")}</Button>
                    <a href={l.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: "sm", variant: "outline" })}><ExternalLink />{t("openLink")}</a>
                    {canEdit && <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => void remove(l.id)}>{t("unlink")}</Button>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </>
  );
}

/** The pencil beside a published version: gives it a name, or takes it away. */
export function VersionName({ number, name, onNamed }: { number: number; name: string | null; onNamed: (name: string | null) => void }) {
  const t = useTranslations("Commerce.storeDrafts");
  const te = useTranslations("Commerce.storeEditor");
  const [open, setOpen] = useState(false);
  const save = async (next: string) => {
    const res = await authFetch(DRAFTS_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "name_version", number, name: next }) }).catch(() => null);
    if (!res?.ok) { toast.error(((await res?.json().catch(() => null)) as { error?: string } | null)?.error ?? t("failed")); return false; }
    onNamed(next || null);
    return true;
  };
  return (
    <>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={t("nameVersion", { version: name ?? te("versionN", { number }) })} onClick={() => setOpen(true)}><Pencil /></Button>
      {open && <NameDialog title={t("versionName")} initial={name ?? ""} optional action={t("save")} onSave={save} onClose={() => setOpen(false)} />}
    </>
  );
}

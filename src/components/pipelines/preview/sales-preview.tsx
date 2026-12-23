"use client";

// P4 UI preview (System B): sales gap features, all with sample data held in this file.
// System A replaces every `P4 UI preview:` sample with tenant data (withTenant) and real routes:
// - TasksView (/tasks): follow-up tasks on contacts, leads and chats, due alerts, My tasks.
// - QuotesView (/pipelines/quotes): quotes with GST, sent as a PDF with a payment link.
// - CompaniesView (/contacts/companies): company records linking several contacts.
// - LeadCsvDialog: import and export leads as CSV (Sales › More).
// - CallButton: tap to call and note the call result (contact panel).
// - GoogleCalendarCard: two-way Google Calendar sync (Appointments › Settings).

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlarmClock, Building2, CalendarDays, Check, Download, FileText, MessageCircle, Phone, PhoneCall, Plus,
  Send, Trash2, Upload, User, Briefcase,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PillChoice, PreviewCard, PreviewPill } from "@/components/preview/preview-kit";
import { cn } from "@/lib/utils";

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// ---------------------------------------------------------------- Tasks

type TaskLink = "contact" | "lead" | "chat";
interface SampleTask { id: string; title: string; who: string; link: TaskLink; due: "overdue" | "today" | "upcoming"; when: string; owner: string; done: boolean }

// P4 UI preview: sample tasks. System A loads the member's tasks (and the team's for admins).
const SAMPLE_TASKS: SampleTask[] = [
  { id: "t1", title: "Call back about bulk order", who: "Ojas Chopra", link: "lead", due: "overdue", when: "Yesterday, 5:00 pm", owner: "You", done: false },
  { id: "t2", title: "Send revised quote", who: "Jatin Desai", link: "lead", due: "today", when: "Today, 11:30 am", owner: "You", done: false },
  { id: "t3", title: "Check delivery address", who: "Esha Naidu", link: "chat", due: "today", when: "Today, 3:00 pm", owner: "Priya Sharma", done: false },
  { id: "t4", title: "Ask for a review", who: "Uma Verma", link: "contact", due: "upcoming", when: "Tomorrow, 10:00 am", owner: "You", done: false },
  { id: "t5", title: "Follow up on payment link", who: "Esha Hegde", link: "chat", due: "upcoming", when: "Fri, 12:00 pm", owner: "Arjun Mehta", done: false },
  { id: "t6", title: "Share new catalogue", who: "Esha Thomas", link: "contact", due: "today", when: "Today, 9:00 am", owner: "You", done: true },
];

const LINK_ICON = { contact: User, lead: Briefcase, chat: MessageCircle } as const;

export function TasksView() {
  const t = useTranslations("P4Preview.sales.tasks");
  const [tasks, setTasks] = useState(SAMPLE_TASKS);
  const [filter, setFilter] = useState<"mine" | "all">("mine");
  const [creating, setCreating] = useState(false);
  const shown = tasks.filter((task) => filter === "all" || task.owner === "You");
  const groups = (["overdue", "today", "upcoming"] as const).map((due) => ({ due, items: shown.filter((x) => x.due === due) }));
  const overdue = shown.filter((x) => x.due === "overdue" && !x.done).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <PillChoice label={t("show")} value={filter} onChange={setFilter} options={[{ value: "mine", label: t("mine") }, { value: "all", label: t("all") }]} />
        {overdue > 0 && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/10 px-3 py-1 text-xs font-medium text-red-700 dark:text-red-300">
            <AlarmClock className="size-3.5" aria-hidden />{t("overdueCount", { count: overdue })}
          </span>
        )}
        <PreviewPill />
        <Button className="ml-auto rounded-full" onClick={() => setCreating(true)}><Plus className="size-4" aria-hidden />{t("new")}</Button>
      </div>
      {groups.map(({ due, items }) => items.length > 0 && (
        <section key={due} className="space-y-2">
          <h2 className={cn("text-xs font-semibold uppercase tracking-wide", due === "overdue" ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>{t(`due.${due}`)}</h2>
          <ul className="divide-y rounded-xl border bg-card">
            {items.map((task) => {
              const Icon = LINK_ICON[task.link];
              return (
                <li key={task.id} className="flex items-center gap-3 px-4 py-3">
                  <button type="button" aria-label={t("markDone")} aria-pressed={task.done}
                    onClick={() => setTasks((all) => all.map((x) => (x.id === task.id ? { ...x, done: !x.done } : x)))}
                    className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      task.done ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40")}>
                    {task.done && <Check className="size-3.5" aria-hidden />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <p className={cn("text-sm font-medium", task.done && "text-muted-foreground line-through")}>{task.title}</p>
                    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1"><Icon className="size-3" aria-hidden />{task.who}</span>
                      <span>{task.when}</span>
                      {filter === "all" && <span>{task.owner}</span>}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <NewTaskDialog open={creating} onOpenChange={setCreating} onCreate={(task) => setTasks((all) => [task, ...all])} />
    </div>
  );
}

function NewTaskDialog({ open, onOpenChange, onCreate }: { open: boolean; onOpenChange: (o: boolean) => void; onCreate: (t: SampleTask) => void }) {
  const t = useTranslations("P4Preview.sales.tasks");
  const [title, setTitle] = useState("");
  const [link, setLink] = useState<TaskLink>("lead");
  const [due, setDue] = useState<"today" | "upcoming">("today");
  const [alert, setAlert] = useState(true);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{t("new")}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("titlePlaceholder")} aria-label={t("titlePlaceholder")} className="rounded-xl bg-muted" />
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">{t("linkTo")}</p>
            <PillChoice label={t("linkTo")} value={link} onChange={setLink}
              options={[{ value: "contact", label: t("link.contact") }, { value: "lead", label: t("link.lead") }, { value: "chat", label: t("link.chat") }]} />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">{t("dueLabel")}</p>
            <PillChoice label={t("dueLabel")} value={due} onChange={setDue} options={[{ value: "today", label: t("due.today") }, { value: "upcoming", label: t("due.upcoming") }]} />
          </div>
          <label className="flex items-center justify-between gap-3 rounded-xl bg-muted/60 px-3 py-2.5 text-sm">
            {t("alert")}
            <Switch checked={alert} onCheckedChange={setAlert} />
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" className="rounded-full" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button className="rounded-full" disabled={!title.trim()} onClick={() => {
            onCreate({ id: `n${Date.now()}`, title: title.trim(), who: "Ojas Chopra", link, due, when: due === "today" ? t("laterToday") : t("tomorrow"), owner: "You", done: false });
            setTitle(""); onOpenChange(false);
          }}>{t("create")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Quotes

interface QuoteLine { name: string; qty: number; price: number; gst: number }
// P4 UI preview: sample quotes. System A stores quotes on the lead and renders the PDF on the server.
const SAMPLE_QUOTES = [
  { id: "Q-1007", who: "Jatin Desai", lead: "Wedding order - 40 sarees", total: 186_480, status: "sent" as const, date: "10 Dec" },
  { id: "Q-1006", who: "Ojas Chopra", lead: "Office gifting", total: 54_280, status: "accepted" as const, date: "8 Dec" },
  { id: "Q-1005", who: "Esha Naidu", lead: "Bulk cushion covers", total: 23_600, status: "paid" as const, date: "2 Dec" },
  { id: "Q-1004", who: "Uma Verma", lead: "Festive hampers", total: 12_390, status: "draft" as const, date: "30 Nov" },
];
const STATUS_TONE = {
  draft: "bg-muted text-muted-foreground",
  sent: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  accepted: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
  paid: "bg-green-500/10 text-green-700 dark:text-green-300",
} as const;

export function QuotesView() {
  const t = useTranslations("P4Preview.sales.quotes");
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
        <PreviewPill />
        <Button className="ml-auto rounded-full" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden />{t("new")}</Button>
      </div>
      <ul className="divide-y rounded-xl border bg-card">
        {SAMPLE_QUOTES.map((q) => (
          <li key={q.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{q.id} · {q.lead}</p>
              <p className="text-xs text-muted-foreground">{q.who} · {q.date}</p>
            </div>
            <span className="text-sm font-semibold tabular-nums">{inr(q.total)}</span>
            <span className={cn("rounded-full px-2.5 py-0.5 text-xs font-medium", STATUS_TONE[q.status])}>{t(`status.${q.status}`)}</span>
          </li>
        ))}
      </ul>
      <QuoteBuilderDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}

export function QuoteBuilderDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const t = useTranslations("P4Preview.sales.quotes");
  const [lines, setLines] = useState<QuoteLine[]>([
    { name: "Pochampally Ikat Silk Saree", qty: 10, price: 8_500, gst: 5 },
    { name: "Gift packing", qty: 10, price: 150, gst: 18 },
  ]);
  const [payLink, setPayLink] = useState(true);
  const totals = useMemo(() => {
    const sub = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const gst = lines.reduce((s, l) => s + (l.qty * l.price * l.gst) / 100, 0);
    return { sub, gst, total: sub + gst };
  }, [lines]);
  const set = (i: number, patch: Partial<QuoteLine>) => setLines((all) => all.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("new")}</DialogTitle>
          <DialogDescription>{t("builderHint")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <div className="hidden grid-cols-[1fr_4rem_6rem_4.5rem_2rem] gap-2 px-1 text-xs font-medium text-muted-foreground sm:grid">
            <span>{t("item")}</span><span>{t("qty")}</span><span>{t("price")}</span><span>{t("gst")}</span><span />
          </div>
          {lines.map((l, i) => (
            <div key={i} className="grid grid-cols-[1fr_auto] gap-2 rounded-xl bg-muted/50 p-2 sm:grid-cols-[1fr_4rem_6rem_4.5rem_2rem] sm:bg-transparent sm:p-0">
              <Input aria-label={t("item")} value={l.name} onChange={(e) => set(i, { name: e.target.value })} className="col-span-2 rounded-xl bg-muted sm:col-span-1" />
              <Input aria-label={t("qty")} inputMode="numeric" value={l.qty} onChange={(e) => set(i, { qty: Number(e.target.value.replace(/\D/g, "")) || 0 })} className="rounded-xl bg-muted" />
              <Input aria-label={t("price")} inputMode="decimal" value={l.price} onChange={(e) => set(i, { price: Number(e.target.value.replace(/[^\d.]/g, "")) || 0 })} className="rounded-xl bg-muted" />
              <select aria-label={t("gst")} value={l.gst} onChange={(e) => set(i, { gst: Number(e.target.value) })}
                className="h-9 rounded-xl bg-muted px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}
              </select>
              <Button variant="ghost" size="icon" aria-label={t("remove")} onClick={() => setLines((all) => all.filter((_, j) => j !== i))}><Trash2 className="size-4" /></Button>
            </div>
          ))}
          <Button variant="outline" size="sm" className="rounded-full" onClick={() => setLines((all) => [...all, { name: "", qty: 1, price: 0, gst: 18 }])}>
            <Plus className="size-3.5" aria-hidden />{t("addItem")}
          </Button>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3 rounded-xl bg-muted/60 p-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={payLink} onCheckedChange={setPayLink} />{t("withPayLink")}</label>
          <dl className="grid grid-cols-[auto_auto] gap-x-4 text-sm tabular-nums">
            <dt className="text-muted-foreground">{t("subtotal")}</dt><dd className="text-right">{inr(totals.sub)}</dd>
            <dt className="text-muted-foreground">{t("gstTotal")}</dt><dd className="text-right">{inr(totals.gst)}</dd>
            <dt className="font-semibold">{t("total")}</dt><dd className="text-right font-semibold">{inr(totals.total)}</dd>
          </dl>
        </div>
        <DialogFooter>
          <Button variant="outline" className="rounded-full" onClick={() => toast.message(t("pdfPreview"))}><Download className="size-4" aria-hidden />{t("downloadPdf")}</Button>
          <Button className="rounded-full" onClick={() => { toast.success(t("sentPreview")); onOpenChange(false); }}><Send className="size-4" aria-hidden />{t("send")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Companies

// P4 UI preview: sample companies. System A adds a companies table linked to contacts.
const SAMPLE_COMPANIES = [
  { name: "Sharma Textiles Pvt Ltd", city: "Surat", gstin: "24AAACS1234F1Z5", people: ["Ojas Chopra", "Jatin Desai", "Neha Kapoor"], leads: 3, value: 240_760 },
  { name: "Kapoor Events", city: "Delhi", gstin: "07AAFCK5678K1Z2", people: ["Esha Naidu", "Uma Verma"], leads: 1, value: 54_280 },
  { name: "Mehta Gifting Co.", city: "Mumbai", gstin: "27AAGCM9012L1Z8", people: ["Arjun Mehta"], leads: 2, value: 36_000 },
];

export function NewCompanyButton() {
  const t = useTranslations("P4Preview.sales.companies");
  return <Button onClick={() => toast.message(t("newPreview"))}><Plus className="size-4" aria-hidden />{t("new")}</Button>;
}

export function CompaniesView() {
  const t = useTranslations("P4Preview.sales.companies");
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="ps-4 text-sm text-muted-foreground">{t("intro")}</p>
        <PreviewPill />
      </div>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {SAMPLE_COMPANIES.map((c) => (
          <article key={c.name} className="space-y-3 rounded-xl border bg-card p-4">
            <div className="flex items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><Building2 className="size-4" aria-hidden /></span>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold">{c.name}</h3>
                <p className="text-xs text-muted-foreground">{c.city} · {t("gstin")} {c.gstin}</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {c.people.map((p) => <span key={p} className="rounded-full bg-muted px-2.5 py-0.5 text-xs">{p}</span>)}
            </div>
            <p className="text-xs text-muted-foreground">{t("summary", { leads: c.leads, value: inr(c.value) })}</p>
          </article>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Lead CSV

export function LeadCsvDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const t = useTranslations("P4Preview.sales.csv");
  const [mode, setMode] = useState<"import" | "export">("import");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("hint")}</DialogDescription>
        </DialogHeader>
        <PillChoice label={t("title")} value={mode} onChange={setMode} options={[{ value: "import", label: t("import") }, { value: "export", label: t("export") }]} />
        {mode === "import" ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-dashed bg-muted/40 px-4 py-8 text-center">
            <Upload className="size-6 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium">{t("drop")}</p>
            <p className="text-xs text-muted-foreground">{t("columns")}</p>
          </div>
        ) : (
          <p className="rounded-xl bg-muted/60 p-3 text-sm">{t("exportHint")}</p>
        )}
        <DialogFooter>
          <Button className="rounded-full" onClick={() => { toast.message(t("done")); onOpenChange(false); }}>
            {mode === "import" ? <Upload className="size-4" aria-hidden /> : <Download className="size-4" aria-hidden />}
            {mode === "import" ? t("chooseFile") : t("download")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Tap to call

const CALL_RESULTS = ["connected", "noAnswer", "busy", "callBack", "wrongNumber"] as const;

/** Call button for a contact: opens the phone dialer, then asks how the call went. */
export function CallButton({ phone, name }: { phone?: string | null; name?: string | null }) {
  const t = useTranslations("P4Preview.sales.call");
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<(typeof CALL_RESULTS)[number]>("connected");
  const [note, setNote] = useState("");
  if (!phone) return null;
  return (
    <>
      <Button variant="outline" size="sm" className="rounded-full" onClick={() => { window.location.href = `tel:${phone.replace(/[^\d+]/g, "")}`; setOpen(true); }}>
        <Phone className="size-3.5" aria-hidden />{t("call")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><PhoneCall className="size-4" aria-hidden />{t("howWent", { name: name || phone })}</DialogTitle>
            <DialogDescription>{t("hint")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-1.5">
            {CALL_RESULTS.map((r) => (
              <button key={r} type="button" aria-pressed={result === r} onClick={() => setResult(r)}
                className={cn("rounded-full px-3 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  result === r ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent")}>
                {t(`result.${r}`)}
              </button>
            ))}
          </div>
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder={t("notePlaceholder")} aria-label={t("notePlaceholder")} className="rounded-xl bg-muted" />
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setOpen(false)}>{t("skip")}</Button>
            <Button className="rounded-full" onClick={() => { toast.success(t("saved")); setOpen(false); setNote(""); }}>{t("save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------- Google Calendar

export function GoogleCalendarCard() {
  const t = useTranslations("P4Preview.sales.calendar");
  const [connected, setConnected] = useState(false);
  const [twoWay, setTwoWay] = useState(true);
  return (
    <PreviewCard icon={CalendarDays} title={t("title")} hint={t("hint")}
      action={<Button size="sm" variant={connected ? "outline" : "default"} className="rounded-full" onClick={() => setConnected(!connected)}>{connected ? t("disconnect") : t("connect")}</Button>}>
      {connected && (
        <div className="space-y-2">
          {/* P4 UI preview: a sample connected account. */}
          <p className="text-sm">{t("connectedAs", { email: "owner@demostore.in" })}</p>
          <label className="flex items-center justify-between gap-3 rounded-xl bg-muted/60 px-3 py-2.5 text-sm">
            {t("twoWay")}
            <Switch checked={twoWay} onCheckedChange={setTwoWay} />
          </label>
        </div>
      )}
    </PreviewCard>
  );
}

"use client";

// v2.4-f: the anonymous web form page (/f/<key>). One screen at a time; each screen's button saves that
// step, so a visitor can leave and come back. A personal link's `r` is kept in sessionStorage (it names the
// contact and is sent back with each save); an anonymous visitor's draft token is kept in localStorage under
// bx-webform:<key>. 410 drops the token and starts again; 429 asks to try again shortly.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckCircle2, Download, Loader2 } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import type { AfterFinish } from "@/lib/web-forms/after-submit";
import { isInputField } from "@/lib/whatsapp/forms/definition";
import type { FormField } from "@/lib/whatsapp/forms/types";
import { draftCredential, loadPublicForm, openPublicDraft, savePublicStep, type PublicError, type PublicForm } from "./web-form-api";

type Answers = Record<string, unknown>;
type Phase = "loading" | "missing" | "ready" | "done";

const tokenKey = (key: string) => `bx-webform:${key}`;
const refKey = (key: string) => `bx-webform-ref:${key}`;

function storage(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The personal link's ref: from the URL (then kept for this tab and taken off the address bar) or from this tab. */
function readRef(key: string): string | undefined {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("r");
  if (fromUrl) {
    storage("session")?.setItem(refKey(key), fromUrl);
    url.searchParams.delete("r");
    window.history.replaceState(null, "", url.pathname + (url.search ? url.search : ""));
    return fromUrl;
  }
  return storage("session")?.getItem(refKey(key)) ?? undefined;
}

/** How long the thank-you card is seen before the visitor goes to the form's address. */
export const LEAVE_AFTER_MS = 5000;

/** Opens the form's address after a moment; the message only and a file open nothing. Returns how to call it off. */
export function leaveSoon(after: AfterFinish | undefined, open: () => void): (() => void) | undefined {
  if (after?.type !== "url") return undefined;
  const timer = setTimeout(open, LEAVE_AFTER_MS);
  return () => clearTimeout(timer);
}

/**
 * The thank-you card. An address opens by itself in the same tab, also where the form sits inside a shop page: that is no frame, and a
 * new tab would be blocked. It is a click on the card's own link, so both ways send no referrer, and the link stays if the browser stops it.
 * The visitor's own click calls the timer off, so Back does not send them away again. The heading takes the focus: the button that had it is gone.
 */
export function FinishedCard({ name, message, after }: { name?: string; message: string; after?: AfterFinish }) {
  const t = useTranslations("WebForms.public");
  const link = useRef<HTMLAnchorElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const stay = useRef<(() => void) | undefined>(undefined);
  useEffect(() => heading.current?.focus(), []);
  useEffect(() => (stay.current = leaveSoon(after, () => link.current?.click())), [after]);
  return (
    <div className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-card p-8 text-center">
      <CheckCircle2 className="mx-auto h-10 w-10 text-primary" aria-hidden />
      <h1 ref={heading} tabIndex={-1} aria-describedby={after ? "wf-finished wf-after" : "wf-finished"} className="text-lg font-semibold text-foreground outline-none!">{name}</h1>
      <p id="wf-finished" className="text-sm text-muted-foreground">{message}</p>
      {after && (
        <>
          <p id="wf-after" className="text-sm break-words text-foreground">{after.type === "url" ? t("goingTo", { site: new URL(after.url).host }) : after.name}</p>
          <a ref={link} href={after.url} rel="noopener noreferrer" referrerPolicy="no-referrer" aria-describedby="wf-after" onClick={() => stay.current?.()} onAuxClick={() => stay.current?.()} className={buttonVariants()}>
            {after.type === "file" && <Download aria-hidden />}
            {t(after.type === "url" ? "continue" : "download")}
          </a>
        </>
      )}
    </div>
  );
}

export function PublicWebForm({ formKey }: { formKey: string }) {
  const t = useTranslations("WebForms.public");
  const tErr = useTranslations("WebForms.public.errors");
  const [phase, setPhase] = useState<Phase>("loading");
  const [form, setForm] = useState<PublicForm | null>(null);
  const [credential, setCredential] = useState<{ token?: string; ref?: string }>({});
  const [answers, setAnswers] = useState<Answers>({});
  const [screen, setScreen] = useState(0);
  const [reached, setReached] = useState(0);
  const [errors, setErrors] = useState<PublicError[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [after, setAfter] = useState<AfterFinish>();
  const [busy, setBusy] = useState(false);
  const honeypot = useRef<HTMLInputElement>(null);

  const start = useCallback(async () => {
    setPhase("loading");
    setNotice(null);
    const loaded = await loadPublicForm(formKey);
    if (!loaded.ok) {
      if (loaded.status === 429) {
        setNotice(tErr("too_many_requests"));
        setPhase("ready");
        return;
      }
      setPhase("missing");
      return;
    }
    setForm(loaded.data);
    const ref = readRef(formKey);
    const token = ref ? undefined : storage("local")?.getItem(tokenKey(formKey)) ?? undefined;
    const website = honeypot.current?.value ?? "";
    let opened = await openPublicDraft(formKey, ref ? { ref } : token ? { token } : {}, website);
    if (!opened.ok && opened.status === 410 && token) {
      storage("local")?.removeItem(tokenKey(formKey));
      opened = await openPublicDraft(formKey, {}, website);
    }
    if (!opened.ok) {
      if (opened.status === 404) setPhase("missing");
      else {
        setNotice(opened.status === 429 ? tErr("too_many_requests") : tErr("generic"));
        setPhase("ready");
      }
      return;
    }
    // The server's answer decides: a ref it did not accept (expired, contact merged, edited) came back as a token.
    const next = draftCredential(opened.data, ref ? { ref } : { token });
    if (opened.data.token) storage("local")?.setItem(tokenKey(formKey), opened.data.token);
    if (ref && !next.ref) storage("session")?.removeItem(refKey(formKey));
    setCredential(next);
    setAnswers(opened.data.answers ?? {});
    const lastScreen = loaded.data.definition.screens.length - 1;
    const step = Math.min(opened.data.step ?? 0, lastScreen);
    setReached(step);
    setScreen(step);
    setPhase("ready");
  }, [formKey, tErr]);

  useEffect(() => {
    // Loads once on mount; start() only sets state after its awaits.
    void start();
  }, [start]);

  if (phase === "loading") {
    return (
      <div className="flex w-full max-w-lg items-center justify-center py-24 opacity-75" role="status">
        <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
        <span className="sr-only">{t("loading")}</span>
      </div>
    );
  }
  if (phase === "missing") {
    return <p className="w-full max-w-lg py-24 text-center text-sm opacity-75">{t("notFound")}</p>;
  }
  if (phase === "done") {
    return <FinishedCard name={form?.name} message={form?.success_message || t("done")} after={after} />;
  }
  if (!form) {
    return (
      <div className="w-full max-w-lg space-y-3 py-24 text-center">
        <p className="text-sm opacity-75">{notice ?? tErr("generic")}</p>
        {/* Solid in dark mode too: the page behind it has its own colors, and may be light. */}
        <Button variant="outline" className="text-card-foreground dark:bg-card dark:hover:bg-muted" onClick={() => void start()}>{t("tryAgain")}</Button>
      </div>
    );
  }

  const screens = form.definition.screens;
  const current = screens[Math.min(screen, screens.length - 1)];
  const last = screen === screens.length - 1;
  const fieldErrors = (id: string) => errors.filter((e) => e.field === id).map((e) => tErr.has(e.code) ? tErr(e.code) : tErr("invalid"));
  const set = (id: string, value: unknown) => setAnswers((a) => ({ ...a, [id]: value }));

  async function submit() {
    if (busy) return;
    setBusy(true);
    setErrors([]);
    setNotice(null);
    try {
      const own: Answers = {};
      for (const field of current.fields) if (isInputField(field.type) && field.id in answers) own[field.id] = answers[field.id];
      const result = await savePublicStep(formKey, {
        ...credential, screen, answers: own, finish: last, website: honeypot.current?.value ?? "",
      });
      if (result.ok) {
        if (result.data.finished) {
          storage("local")?.removeItem(tokenKey(formKey));
          storage("session")?.removeItem(refKey(formKey));
          setAfter(result.data.after);
          setPhase("done");
          return;
        }
        setReached((r) => Math.max(r, result.data.step));
        setScreen((s) => Math.min(s + 1, screens.length - 1));
        return;
      }
      if (result.status === 400 && result.errors.length) {
        setErrors(result.errors);
        if (result.errors.some((e) => e.field === "")) setNotice(tErr("screen"));
        else {
          // Finishing checks every screen again: show the first screen with an error (the form may have changed).
          const here = new Set(current.fields.map((f) => f.id));
          if (!result.errors.some((e) => here.has(e.field))) {
            const at = screens.findIndex((sc) => sc.fields.some((f) => result.errors.some((e) => e.field === f.id)));
            if (at >= 0) setScreen(at);
            else setNotice(tErr("screen"));
          }
        }
        return;
      }
      if (result.status === 410 || result.status === 409) {
        storage("local")?.removeItem(tokenKey(formKey));
        setNotice(tErr(result.status === 410 ? "draft_gone" : "finished"));
        if (result.status === 410) await start();
        return;
      }
      setNotice(result.status === 429 ? tErr("too_many_requests") : result.status === 404 ? t("notFound") : tErr("generic"));
    } catch {
      setNotice(tErr("generic"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="w-full max-w-lg space-y-6 rounded-2xl border border-border bg-card p-6 text-card-foreground sm:p-8"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      noValidate
    >
      <header className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">{form.name}</p>
        <h1 className="text-xl font-semibold text-foreground">{current.title}</h1>
        {screens.length > 1 && (
          <p className="text-xs text-muted-foreground">{t("stepOf", { n: screen + 1, total: screens.length })}</p>
        )}
      </header>

      {/* Honeypot: off-screen for people (not display:none, which many bots skip); its value goes with every call. */}
      <input
        ref={honeypot}
        type="text"
        name="website"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden
        className="absolute -left-[9999px] h-0 w-0 opacity-0"
      />

      <div className="space-y-5">
        {current.fields.map((field) => (
          <PublicField key={field.id} field={field} value={answers[field.id]} onChange={(v) => set(field.id, v)} errors={fieldErrors(field.id)} />
        ))}
      </div>

      {notice && <p role="alert" className="text-sm text-destructive">{notice}</p>}

      <div className="flex items-center justify-between gap-3">
        {screen > 0 ? (
          <Button type="button" variant="ghost" onClick={() => { setErrors([]); setScreen((s) => Math.max(0, s - 1)); }}>
            {t("back")}
          </Button>
        ) : <span />}
        <Button type="submit" disabled={busy || screen > reached}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {current.button_label}
        </Button>
      </div>
      <p className="text-center text-xs text-muted-foreground">{t("savedNote")}</p>
    </form>
  );
}

function PublicField({ field, value, onChange, errors }: {
  field: FormField; value: unknown; onChange: (value: unknown) => void; errors: string[];
}) {
  const t = useTranslations("WebForms.public");
  const id = `wf-${field.id}`;
  const errorId = `${id}-error`;
  const invalid = errors.length > 0;
  const described = invalid ? errorId : field.helper ? `${id}-help` : undefined;

  if (field.type === "heading") return <h2 className="text-base font-semibold text-foreground">{field.label}</h2>;
  if (field.type === "paragraph") return <p className="whitespace-pre-line text-sm text-muted-foreground">{field.label}</p>;

  const label = (
    <Label htmlFor={id}>
      {field.label}
      {!field.required && <span className="ml-1 text-xs font-normal text-muted-foreground">{t("optional")}</span>}
    </Label>
  );
  const help = field.helper ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{field.helper}</p> : null;
  const errorText = invalid ? <p id={errorId} role="alert" className="text-xs text-destructive">{errors.join(" ")}</p> : null;
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";

  let control: React.ReactNode;
  switch (field.type) {
    case "long_text":
      control = <Textarea id={id} value={text} maxLength={field.max ?? 4096} aria-invalid={invalid} aria-describedby={described} onChange={(e) => onChange(e.target.value)} />;
      break;
    case "dropdown":
      control = (
        <OptionSelect id={id} value={text} invalid={invalid} placeholder={t("choose")}
          options={(field.options ?? []).map((o) => ({ value: o.id, label: o.title }))} onValueChange={onChange} />
      );
      break;
    case "radio":
      control = (
        <RadioGroup id={id} value={text} onValueChange={onChange} aria-invalid={invalid} aria-describedby={described}>
          {(field.options ?? []).map((o) => (
            <div key={o.id} className="flex items-center gap-2">
              <RadioGroupItem id={`${id}-${o.id}`} value={o.id} />
              <Label htmlFor={`${id}-${o.id}`} className="font-normal">{o.title}</Label>
            </div>
          ))}
        </RadioGroup>
      );
      break;
    case "checkboxes": {
      const picked = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
      control = (
        <div id={id} role="group" aria-describedby={described} className="space-y-2">
          {(field.options ?? []).map((o) => (
            <div key={o.id} className="flex items-center gap-2">
              <Checkbox id={`${id}-${o.id}`} checked={picked.includes(o.id)}
                onCheckedChange={(on) => onChange(on === true ? [...picked, o.id] : picked.filter((p) => p !== o.id))} />
              <Label htmlFor={`${id}-${o.id}`} className="font-normal">{o.title}</Label>
            </div>
          ))}
        </div>
      );
      break;
    }
    case "opt_in":
      return (
        <div className="space-y-1">
          <div className="flex items-start gap-2">
            <Checkbox id={id} checked={value === true} aria-invalid={invalid} aria-describedby={described} onCheckedChange={(on) => onChange(on === true)} />
            <Label htmlFor={id} className="font-normal leading-snug">{field.label}</Label>
          </div>
          {help}
          {errorText}
        </div>
      );
    default: {
      const type = field.type === "email" ? "email" : field.type === "phone" ? "tel" : field.type === "number" ? "number" : field.type === "date" ? "date" : "text";
      control = (
        <Input id={id} type={type} value={text} maxLength={field.type === "short_text" ? field.max ?? 4096 : undefined}
          inputMode={field.type === "number" ? "decimal" : undefined} aria-invalid={invalid} aria-describedby={described}
          onChange={(e) => onChange(e.target.value)} />
      );
    }
  }
  return (
    <div className="space-y-1.5">
      {label}
      {control}
      {help}
      {errorText}
    </div>
  );
}

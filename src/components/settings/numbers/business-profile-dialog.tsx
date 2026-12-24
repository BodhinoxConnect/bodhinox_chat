"use client";

/**
 * A number's WhatsApp business profile (about, address, description, email,
 * websites, category, photo). Reads from Meta on open; saving sends the
 * changed fields to Meta and shows Meta's fresh copy. Admins edit beside a phone that
 * shows the profile as customers see it; members see only the phone. Mount it per number from the numbers list.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, EllipsisVertical, Globe, Loader2, Mail, MapPin, Store, Upload, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { safePictureUrl } from "@/components/ads/ad-image";
import { Handset, PHONE_SKIN } from "@/components/flows/phone-frame";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { authFetch } from "@/lib/auth/client";
import {
  BUSINESS_PROFILE_LIMITS as LIMITS,
  BUSINESS_VERTICALS,
  PROFILE_PHOTO_TYPES,
  validateProfilePhoto,
  type BusinessProfile,
} from "@/lib/whatsapp/business-profile";

const phone = PHONE_SKIN.whatsapp;

type Form = { about: string; address: string; description: string; email: string; website1: string; website2: string; vertical: string };

const toForm = (p: BusinessProfile): Form => ({
  about: p.about,
  address: p.address,
  description: p.description,
  email: p.email,
  website1: p.websites[0] ?? "",
  website2: p.websites[1] ?? "",
  vertical: p.vertical,
});

export function BusinessProfileDialog({
  numberId,
  numberLabel,
  open,
  onOpenChange,
  canEdit,
}: {
  numberId: string;
  numberLabel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
}) {
  const t = useTranslations("Settings.businessProfile");
  const [profile, setProfile] = useState<BusinessProfile | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [photo, setPhoto] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const photoInput = useRef<HTMLInputElement>(null);
  const url = `/api/whatsapp/numbers/${encodeURIComponent(numberId)}/profile`;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setLoadError(null);
    setPhoto(null);
    authFetch(url, { cache: "no-store" })
      .then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(typeof json.error === "string" ? json.error : t("loadFailed"));
        return json.profile as BusinessProfile;
      })
      .then((p) => { if (live) { setProfile(p); setForm(toForm(p)); } })
      .catch((err) => { if (live) setLoadError(err instanceof Error ? err.message : t("loadFailed")); })
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [open, url, t, attempt]);

  // The picked photo shows in the preview before it is saved.
  const photoUrl = useMemo(() => (photo ? URL.createObjectURL(photo) : null), [photo]);
  useEffect(() => () => { if (photoUrl) URL.revokeObjectURL(photoUrl); }, [photoUrl]);

  const changes = useMemo(() => {
    if (!form || !profile) return {};
    const before = toForm(profile);
    const out: Record<string, unknown> = {};
    for (const key of ["about", "address", "description", "email", "vertical"] as const) {
      if (form[key].trim() !== before[key].trim()) out[key] = form[key].trim();
    }
    const sites = [form.website1, form.website2].map((s) => s.trim()).filter(Boolean);
    if (sites.join("\n") !== profile.websites.join("\n")) out.websites = sites;
    return out;
  }, [form, profile]);

  const dirty = Object.keys(changes).length > 0 || photo !== null;
  const editable = canEdit && !!form && !loadError;

  const pickPhoto = (file: File | null) => {
    if (!file) return setPhoto(null);
    const problem = validateProfilePhoto(file);
    if (problem) {
      toast.error(t(`photo.${problem}`));
      return;
    }
    setPhoto(file);
  };

  const save = async () => {
    setSaving(true);
    try {
      let init: RequestInit;
      if (photo) {
        const body = new FormData();
        body.set("profile", JSON.stringify(changes));
        body.set("photo", photo);
        init = { method: "PUT", body };
      } else {
        init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(changes) };
      }
      const res = await authFetch(url, init);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : t("saveFailed"));
      if (json.profile) {
        setProfile(json.profile);
        setForm(toForm(json.profile));
      }
      setPhoto(null);
      toast.success(t("saved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const set = (key: keyof Form) => (e: { target: { value: string } }) =>
    setForm((f) => (f ? { ...f, [key]: e.target.value } : f));

  const verticalLabel = (v: string | null) => (v ? t(`verticals.${v as (typeof BUSINESS_VERTICALS)[number]}`) : t("verticalNone"));

  const photoSrc = safePictureUrl(photoUrl ?? profile?.profile_picture_url);
  const avatar = (size: string) =>
    photoSrc ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={photoSrc} alt={t("photoAlt")} className={`${size} shrink-0 rounded-full object-cover`} />
    ) : (
      <span className={`${size} grid shrink-0 place-items-center rounded-full bg-muted text-muted-foreground`} aria-hidden><Store className="size-1/2" /></span>
    );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size={canEdit ? "xl" : "md"} className="w-full gap-0">
        <SheetHeader className="px-4 py-3 pr-14 sm:px-6">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{numberLabel ? t("descriptionFor", { number: numberLabel }) : t("description")}</SheetDescription>
        </SheetHeader>
        <div className="@container min-h-0 flex-1 overflow-y-auto border-t border-separator px-4 py-2 sm:px-6">
          {loading ? (
            <Loader2 className="mx-auto my-10 size-5 animate-spin text-primary" />
          ) : loadError ? (
            <InlineError message={loadError} onRetry={() => setAttempt((n) => n + 1)} />
          ) : form ? (
            <div className={canEdit ? "grid grid-cols-[minmax(0,1fr)] gap-6 @2xl:grid-cols-[minmax(0,1fr)_19rem]" : undefined}>
              {canEdit ? (
                <div className="space-y-4 @2xl:sticky @2xl:top-0 @2xl:self-start">
                  <div className="flex flex-wrap items-center gap-3">
                    {avatar("size-14")}
                    <div className="min-w-32 flex-1">
                      <p className="text-sm font-medium text-foreground">{t("photo.label")}</p>
                      <p id="bp-photo-hint" className="text-xs text-muted-foreground">{t("photo.hint")}</p>
                    </div>
                    <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={saving} aria-describedby="bp-photo-hint" onClick={() => photoInput.current?.click()}>
                      <Upload className="size-4" aria-hidden />
                      {t("photo.upload")}
                    </Button>
                    <input
                      ref={photoInput}
                      type="file"
                      accept={PROFILE_PHOTO_TYPES.join(",")}
                      className="hidden"
                      onChange={(e) => { pickPhoto(e.target.files?.[0] ?? null); e.target.value = ""; }}
                    />
                  </div>
                  <Field id="bp-about" label={t("about")} count={form.about.length} max={LIMITS.about}>
                    <Input id="bp-about" value={form.about} maxLength={LIMITS.about} onChange={set("about")} />
                  </Field>
                  <Field id="bp-description" label={t("descriptionField")} count={form.description.length} max={LIMITS.description}>
                    <Textarea id="bp-description" value={form.description} maxLength={LIMITS.description} onChange={set("description")} rows={3} />
                  </Field>
                  <div className="grid gap-4 @lg:grid-cols-2">
                    <Field id="bp-vertical" label={t("vertical")}>
                      <Select
                        value={form.vertical || null}
                        onValueChange={(v) => { if (v) set("vertical")({ target: { value: String(v) } }); }}
                      >
                        <SelectTrigger id="bp-vertical" className="min-h-11 w-full sm:h-8 sm:min-h-8">
                          <SelectValue placeholder={t("verticalNone")}>{verticalLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {BUSINESS_VERTICALS.map((v) => (
                            <SelectItem key={v} value={v}>{t(`verticals.${v}`)}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field id="bp-email" label={t("email")}>
                      <Input id="bp-email" type="email" value={form.email} maxLength={LIMITS.email} onChange={set("email")} />
                    </Field>
                  </div>
                  <Field id="bp-address" label={t("address")} count={form.address.length} max={LIMITS.address}>
                    <Input id="bp-address" value={form.address} maxLength={LIMITS.address} onChange={set("address")} />
                  </Field>
                  <Field id="bp-website1" label={t("websites")}>
                    <div className="grid gap-2 @lg:grid-cols-2 @lg:gap-4">
                      <Input id="bp-website1" type="url" placeholder="https://" value={form.website1} maxLength={LIMITS.website} onChange={set("website1")} />
                      <Input aria-label={t("website2")} type="url" placeholder="https://" value={form.website2} maxLength={LIMITS.website} onChange={set("website2")} />
                    </div>
                  </Field>
                </div>
              ) : null}
              {/* The profile on the customer's phone, following the fields as they are typed. The handset keeps its own size; a short window scrolls. */}
              <Handset channel="whatsapp" label={t("preview")} className="mx-auto">
                <div aria-hidden className={`flex shrink-0 items-center gap-2 border-b px-2 pb-2 ${phone.bar} ${phone.line}`}>
                  <ChevronLeft className={`size-5 ${phone.icon}`} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t("title")}</span>
                  <EllipsisVertical className={`size-4 ${phone.icon}`} />
                </div>
                <div tabIndex={0} className="slim-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
                  <div className={`flex flex-col items-center px-4 py-3 text-center ${phone.bar}`}>
                    {avatar("size-16")}
                    {numberLabel ? <p className="mt-1.5 max-w-full truncate text-lg font-semibold">{numberLabel}</p> : null}
                    <p className={`text-[13px] ${phone.muted}`}>{verticalLabel(form.vertical || null)}</p>
                    {form.about.trim() ? <p className="mt-1.5 text-[13px] [overflow-wrap:anywhere]">{form.about}</p> : null}
                  </div>
                  <ul className={`space-y-2 px-4 py-3 text-[13px] empty:hidden ${phone.bar}`}>
                    <PhoneLine icon={Store} text={form.description} />
                    <PhoneLine icon={MapPin} text={form.address} />
                    <PhoneLine icon={Mail} text={form.email} link />
                    <PhoneLine icon={Globe} text={form.website1} link />
                    <PhoneLine icon={Globe} text={form.website2} link />
                  </ul>
                </div>
              </Handset>
            </div>
          ) : null}
        </div>
        <SheetFooter className="flex-row flex-wrap justify-end border-t border-separator px-4 py-3 sm:px-6">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("close")}</Button>
          {canEdit ? (
            <Button type="button" onClick={save} disabled={!editable || !dirty || saving}>
              {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              {t("save")}
            </Button>
          ) : null}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/** One line of the profile on the phone; an empty field has no line, as in WhatsApp. */
function PhoneLine({ icon: Icon, text, link }: { icon: LucideIcon; text: string; link?: boolean }) {
  if (!text.trim()) return null;
  return (
    <li className="flex gap-2.5">
      <Icon className={`mt-0.5 size-4 shrink-0 ${phone.muted}`} aria-hidden />
      <span className={`min-w-0 [overflow-wrap:anywhere] ${link ? phone.action : ""}`}>{text}</span>
    </li>
  );
}

function Field({ id, label, count, max, children }: { id: string; label: string; count?: number; max?: number; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <Label htmlFor={id}>{label}</Label>
        {max !== undefined && count !== undefined ? (
          <span className="text-xs text-muted-foreground">{count}/{max}</span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

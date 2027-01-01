"use client";

/** The shop's own font (backlog 297): one WOFF2 file, checked and stored by the server. Where it is drawn is chosen in the font lists below it. */
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, Trash2, Upload } from "lucide-react";
import { OwnFontFace } from "@/components/shop-public/own-font-face";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import { OWN_FONT_FAMILY, OWN_FONT_NAME, type OwnFont } from "@/lib/commerce/shop-templates";
import { useBuilder } from "./builder-context";
import { Field } from "./builder-fields";

/** The same limit as the server's (shop-font-file.ts). */
const MAX_BYTES = 1024 * 1024;

/** What the theme holds after an upload: a first font is drawn for headings and text, another one where the last one was. */
export const withUploaded = (old: OwnFont | undefined, id: string, filename: string): OwnFont =>
  ({ file: `media:${id}`, name: filename.replace(/\.woff2$/i, "").trim().slice(0, OWN_FONT_NAME).trim(), use: old?.use ?? ["heading", "body"] });

export function OwnFontField() {
  const t = useTranslations("Commerce.storeEditor.ownFont");
  const { doc, image, setTheme, addMedia, canEdit } = useBuilder();
  const input = useRef<HTMLInputElement>(null), button = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const own = doc.theme.ownFont;
  // The theme may have changed while the file was on its way.
  const latest = useRef(own);
  useEffect(() => { latest.current = own; }, [own]);
  const upload = async (file: File) => {
    if (file.size > MAX_BYTES) { toast.error(t("tooLarge")); return; }
    setBusy(true);
    const res = await authFetch("/api/commerce/store-site/font", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file }).catch(() => null);
    const data = (await res?.json().catch(() => null)) as { font?: { id: string; url: string }; field?: string; error?: unknown } | null;
    setBusy(false);
    if (!res?.ok || !data?.font) {
      toast.error(data?.field === "font_size" ? t("tooLarge") : data?.field === "font" ? t("refused") : typeof data?.error === "string" ? data.error : t("failed"));
      return;
    }
    addMedia(data.font.id, data.font.url);
    setTheme({ ownFont: withUploaded(latest.current, data.font.id, file.name) });
  };
  return (
    <Field id="own-font" label={t("label")} hint={t("licence")}>
      {own && <OwnFontFace url={image(own.file)} />}
      {own && <p className="truncate text-[15px]" style={{ fontFamily: `${OWN_FONT_FAMILY}, inherit` }}>{own.name}</p>}
      <input ref={input} type="file" accept=".woff2,font/woff2" className="hidden" tabIndex={-1} aria-hidden
        onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void upload(file); }} />
      <div className="flex flex-wrap gap-1.5">
        <Button ref={button} id="own-font" type="button" size="sm" variant="outline" disabled={!canEdit || busy} onClick={() => input.current?.click()}>
          {busy ? <Loader2 className="animate-spin" /> : <Upload />}{t(own ? "replace" : "upload")}
        </Button>
        {own && <Button type="button" size="sm" variant="ghost" disabled={!canEdit || busy} onClick={() => { setTheme({ ownFont: undefined }); button.current?.focus(); }}><Trash2 />{t("remove")}</Button>}
      </div>
    </Field>
  );
}

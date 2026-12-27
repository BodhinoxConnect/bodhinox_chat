"use client";

// A06 (100), behind INSTAGRAM_REF_EXTRAS_ENABLED: the QR code of a ref link and the field for the data it carries. The code is
// made in the browser with the app's own encoder; nothing is stored and nothing is sent anywhere.
import { Download } from "lucide-react";
import { useTranslations } from "next-intl";

import { downloadPng, saveBlob } from "@/components/settings/numbers/whatsapp-link-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IG_REF_DATA_EXAMPLE } from "@/lib/flows/types";
import { IG_REF_DATA } from "@/lib/instagram/ref-links";
import { encodeQr, qrSvgMarkup } from "@/lib/qr/encode";

const DATA_MAX = 64;

/** Whether what was typed may go into a link; empty is a link without data. */
export const refDataOk = (data: string): boolean => data === "" || IG_REF_DATA.test(data);

/** A link's name for its QR code: the key and the data, and the account too when another account's link has the same key. */
export function refQrName(row: { key: string; username: string | null }, rows: readonly { key: string; username: string | null }[], data = ""): string {
  const shared = rows.some((other) => other.key === row.key && other.username !== null && other.username !== row.username);
  return `${shared && row.username ? `${row.username}-` : ""}${row.key}${data ? `-${data}` : ""}`;
}

/** The two downloads of a link's QR code. `name` says which link: it ends the button's spoken name and the file name. */
export function RefQrButtons({ link, name, disabled }: { link: string; name: string; disabled?: boolean }) {
  const t = useTranslations("Instagram.refLinks");
  const file = `instagram-qr-${name}`;
  return (
    <>
      <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={disabled} aria-label={`${t("qrPng")}: ${name}`}
        onClick={() => downloadPng(encodeQr(link), `${file}.png`)}>
        <Download className="size-3.5" />
        {t("qrPng")}
      </Button>
      <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={disabled} aria-label={`${t("qrSvg")}: ${name}`}
        onClick={() => saveBlob(new Blob([qrSvgMarkup(encodeQr(link))], { type: "image/svg+xml" }), `${file}.svg`)}>
        <Download className="size-3.5" />
        {t("qrSvg")}
      </Button>
    </>
  );
}

/** "Extra data": only changes the links shown on the page. Too much is refused, never cut: it may be pasted. A space becomes a hyphen, as in a key. */
export function RefDataField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useTranslations("Instagram.refLinks");
  const bad = !refDataOk(value);
  return (
    <div className="mb-4 max-w-xl space-y-1">
      <label htmlFor="ref-link-data" className="text-foreground block text-sm font-medium">{t("extraData")}</label>
      <Input id="ref-link-data" dir="ltr" value={value} autoComplete="off" autoCapitalize="none" spellCheck={false}
        placeholder={IG_REF_DATA_EXAMPLE} aria-invalid={bad || undefined} aria-describedby={bad ? "ref-link-data-bad ref-link-data-help" : "ref-link-data-help"}
        onChange={(e) => onChange(e.target.value.replace(/\s/g, "-"))} />
      {bad && <p id="ref-link-data-bad" role="alert" className="text-destructive text-xs">{t("extraDataBad", { max: DATA_MAX })}</p>}
      <p id="ref-link-data-help" className="text-muted-foreground text-xs">{t("extraDataHelp", { max: DATA_MAX })}</p>
    </div>
  );
}

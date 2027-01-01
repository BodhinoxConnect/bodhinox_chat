"use client";

/**
 * Backlog 254 (IG_COMMENT_SELLING_ENABLED): the opening message as a picture card, where Instagram allows one, and
 * leaving it out in an open chat. The card's button is the step's opening button. With the switch off only what is
 * saved shows, so it can be seen and taken out.
 */

import { useRef, useState } from "react";
import { Loader2, Upload, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { IgPrivateReplyNodeConfig } from "@/lib/flows/types";
import { INSTAGRAM_LIMITS } from "@/lib/instagram/graph-limits";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import type { BuilderNode } from "../shared";
import { useCommentSellingEnabled } from "../triggers/ig-post-picker";
import { clipChars } from "./ig-node-config";

type OpenerCard = NonNullable<IgPrivateReplyNodeConfig["card"]>;
type T = ReturnType<typeof useTranslations>;
const label = "text-muted-foreground mb-1 block text-xs";
const help = "text-muted-foreground mt-1 text-xs";
const warning = "text-xs text-amber-700 dark:text-amber-400";

const PICTURE_TYPES = ["image/png", "image/jpeg"];
/** A picture Instagram takes on a card. */
export const openerPictureFits = (file: Pick<File, "type" | "size">) => PICTURE_TYPES.includes(file.type) && file.size <= INSTAGRAM_LIMITS.imageBytes;

function CardFields({ id, card, onChange, t }: { id: string; card: OpenerCard; onChange: (card: OpenerCard) => void; t: T }) {
  const tc = useTranslations("Flows.nodes.card");
  const tn = useTranslations("Flows.nodes.igPrivateReply");
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const pick = async (file: File) => {
    if (!openerPictureFits(file)) { toast.error(tn("cardPicture")); return; }
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia("flow-media", file);
      onChange({ ...card, image_url: publicUrl });
    } catch {
      toast.error(t("uploadFailed"));
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor={`${id}-title`} className={label}>{tc("title")}</label>
        <Input id={`${id}-title`} value={card.title} disabled={uploading} aria-invalid={!card.title.trim() || undefined} className="bg-muted"
          onChange={(e) => onChange({ ...card, title: clipChars(e.target.value, INSTAGRAM_LIMITS.cardTitleChars) })} />
        {!card.title.trim() && <p className={`mt-1 ${warning}`}>{tc("titleRequired")}</p>}
      </div>
      <div>
        <label htmlFor={`${id}-subtitle`} className={label}>{tc("subtitle")}</label>
        <Input id={`${id}-subtitle`} value={card.subtitle ?? ""} disabled={uploading} className="bg-muted"
          onChange={(e) => onChange({ ...card, subtitle: clipChars(e.target.value, INSTAGRAM_LIMITS.cardSubtitleChars) })} />
      </div>
      <div>
        <span className={label}>{tc("image")}</span>
        {card.image_url ? (
          <div className="flex items-center gap-2">
            {/* eslint-disable-next-line @next/next/no-img-element -- the workspace's own uploaded file */}
            <img src={card.image_url} alt="" className="border-border h-20 w-36 min-w-0 rounded-md border object-cover" />
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("removeFile")} onClick={() => onChange({ ...card, image_url: undefined })}>
              <X className="size-3.5" />
            </Button>
          </div>
        ) : (
          <>
            <Button type="button" variant="outline" size="sm" disabled={uploading} aria-describedby={`${id}-picture`} onClick={() => fileRef.current?.click()}>
              {uploading ? <><Loader2 className="size-3.5 animate-spin" />{t("uploading")}</> : <><Upload className="size-3.5" />{tn("cardUpload")}</>}
            </Button>
            <p id={`${id}-picture`} className={help}>{tn("cardPicture")}</p>
          </>
        )}
        <input ref={fileRef} type="file" accept={PICTURE_TYPES.join(",")} className="hidden" aria-label={tc("image")}
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void pick(file); }} />
      </div>
    </div>
  );
}

export function IgOpenerFields({ node, waits, onUpdateConfig, t }: {
  node: BuilderNode;
  /** The step has an opening button. */
  waits: boolean;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  t: T;
}) {
  const tn = useTranslations("Flows.nodes.igPrivateReply");
  const enabled = useCommentSellingEnabled();
  const id = `private-opener-${node.node_key}`;
  const asCard = node.config.opener === "card";
  const skip = node.config.skip_when_open === true;
  const saved = node.config.card && typeof node.config.card === "object" ? node.config.card as Partial<OpenerCard> : {};
  const card: OpenerCard = { ...saved, title: typeof saved.title === "string" ? saved.title : "" };
  if (!enabled && !asCard && !skip) return null;
  return (
    <div className="space-y-3">
      {!enabled && <p role="status" className={warning}>{tn("sellingOff")}</p>}
      <div>
        <label htmlFor={id} className={label}>{tn("opener")}</label>
        <Select value={asCard ? "card" : "text"} onValueChange={(v) => onUpdateConfig(v === "card" ? { opener: "card", card } : { opener: undefined })}>
          <SelectTrigger id={id} className="bg-muted" aria-describedby={asCard ? `${id}-note` : undefined}>
            <SelectValue>{(v: string) => tn(v === "card" ? "openerCard" : "openerText")}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="text">{tn("openerText")}</SelectItem>
            <SelectItem value="card">{tn("openerCard")}</SelectItem>
          </SelectContent>
        </Select>
        {asCard && <p id={`${id}-note`} className={help}>{tn("cardNote")}</p>}
        {asCard && !waits && <p role="status" className={`mt-1 ${warning}`}>{tn("cardNeedsButton")}</p>}
      </div>
      {asCard && <CardFields id={id} card={card} onChange={(next) => onUpdateConfig({ card: next })} t={t} />}
      {(waits || skip) && (
        <div>
          <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs pointer-coarse:min-h-11">
            <Checkbox checked={skip} aria-describedby={`${id}-skip`} onCheckedChange={(on) => onUpdateConfig({ skip_when_open: on === true ? true : undefined })} />
            {tn("skipOpen")}
          </label>
          <p id={`${id}-skip`} className={help}>{tn("skipOpenHelp")}</p>
        </div>
      )}
    </div>
  );
}

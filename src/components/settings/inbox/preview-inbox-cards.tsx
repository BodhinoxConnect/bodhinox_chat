"use client";

// P4 UI preview (System B): Settings › Inbox, holiday dates for the away reply and a customer
// rating after a chat is closed. Nothing is saved. System A must wire: a holiday-dates list on the
// workspace inbox settings (the away-reply sender treats those whole days as closed, in the
// workspace time zone) and a rating setting plus a rating message sent when a chat is closed
// (queued, with an outbound intent so it is never re-sent blindly), with answers stored per
// conversation inside withTenant for reports.

import { useState } from "react";
import { CalendarOff, Plus, Star, X } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PreviewCard, ToggleRow } from "@/components/preview/preview-kit";
import { PREVIEW_FIELD } from "@/components/settings/integrations/preview-website-cards";
import { cn } from "@/lib/utils";
import { DatePicker } from "@/components/ui/date-picker";

type Holiday = { date: string; name: string };

// P4 UI preview: sample holidays.
const SAMPLE_HOLIDAYS: Holiday[] = [
  { date: "2026-12-25", name: "Christmas" },
  { date: "2027-01-26", name: "Republic Day" },
  { date: "2027-03-22", name: "Holi" },
];

export function HolidayDatesPreviewCard() {
  const t = useTranslations("P4Preview.integrations");
  const format = useFormatter();
  const [on, setOn] = useState(true);
  const [list, setList] = useState<Holiday[]>(SAMPLE_HOLIDAYS);
  const [date, setDate] = useState("");
  const [name, setName] = useState("");

  const add = () => {
    if (!date || list.some((h) => h.date === date)) return;
    setList((l) => [...l, { date, name: name.trim() }].sort((a, b) => a.date.localeCompare(b.date)));
    setDate("");
    setName("");
  };
  // A calendar day, not an instant: format it in UTC so it never shifts a day.
  const label = (iso: string) => format.dateTime(new Date(`${iso}T00:00:00Z`), { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

  return (
    <PreviewCard icon={CalendarOff} title={t("holidays.title")} hint={t("holidays.hint")}>
      <ToggleRow title={t("holidays.enable")} hint={t("holidays.enableHint")} checked={on} onChange={setOn}>
        <div className="w-full space-y-3">
          {list.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t("holidays.empty")}</p>
          ) : (
            <ul className="divide-y rounded-xl border bg-card">
              {list.map((h) => (
                <li key={h.date} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-foreground">{label(h.date)}</p>
                    {h.name && <p className="truncate text-xs text-muted-foreground">{h.name}</p>}
                  </div>
                  <Button type="button" size="icon" variant="ghost" className="size-11 rounded-full sm:size-8"
                    aria-label={t("holidays.remove", { date: label(h.date) })}
                    onClick={() => setList((l) => l.filter((x) => x.date !== h.date))}>
                    <X className="size-4" aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <DatePicker label={t("holidays.date")} value={date} onChange={(v) => setDate(v)} className="w-full sm:w-44" />
            <Input aria-label={t("holidays.name")} placeholder={t("holidays.namePlaceholder")} value={name} maxLength={60}
              onChange={(e) => setName(e.target.value)} className={cn(PREVIEW_FIELD, "min-w-0 flex-1 basis-40")} />
            <Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full sm:min-h-8" disabled={!date} onClick={add}>
              <Plus className="size-3.5" aria-hidden />{t("holidays.add")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("holidays.awayNote")}</p>
        </div>
      </ToggleRow>
    </PreviewCard>
  );
}

export function ChatRatingPreviewCard() {
  const t = useTranslations("P4Preview.integrations");
  const [on, setOn] = useState(true);
  const [question, setQuestion] = useState(() => t("rating.questionDefault"));
  const [thanks, setThanks] = useState(() => t("rating.thanksDefault"));
  const [stars, setStars] = useState(0);

  return (
    <PreviewCard icon={Star} title={t("rating.title")} hint={t("rating.hint")}>
      <ToggleRow title={t("rating.enable")} hint={t("rating.enableHint")} checked={on} onChange={setOn}>
        <div className="grid w-full gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="space-y-2">
              <label htmlFor="rating-question" className="text-[13px] font-medium text-foreground">{t("rating.question")}</label>
              <Input id="rating-question" value={question} maxLength={200} onChange={(e) => setQuestion(e.target.value)} className={PREVIEW_FIELD} />
            </div>
            <div className="space-y-2">
              <label htmlFor="rating-thanks" className="text-[13px] font-medium text-foreground">{t("rating.thanks")}</label>
              <Input id="rating-thanks" value={thanks} maxLength={200} onChange={(e) => setThanks(e.target.value)} className={PREVIEW_FIELD} />
            </div>
          </div>
          {/* How the customer sees it in WhatsApp (try the stars). */}
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-foreground">{t("rating.preview")}</p>
            <div className="space-y-2 rounded-xl bg-muted/40 p-3">
              <div className="max-w-[90%] space-y-2 rounded-2xl rounded-tl-md bg-card px-3 py-2.5 shadow-sm">
                <p className="text-[13px] text-foreground">{question}</p>
                <div role="radiogroup" aria-label={t("rating.preview")} className="flex gap-0.5 sm:gap-1">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button key={n} type="button" role="radio" aria-checked={stars === n} aria-label={t("rating.stars", { count: n })}
                      onClick={() => setStars(n)}
                      className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:size-8 sm:flex-none">
                      <Star className={cn("size-5", n <= stars ? "fill-amber-400 text-amber-400" : "text-muted-foreground/50")} aria-hidden />
                    </button>
                  ))}
                </div>
              </div>
              {stars > 0 && (
                <div className="ml-auto max-w-[90%] rounded-2xl rounded-tr-md bg-card px-3 py-2.5 text-[13px] text-foreground shadow-sm">{thanks}</div>
              )}
            </div>
          </div>
        </div>
      </ToggleRow>
    </PreviewCard>
  );
}

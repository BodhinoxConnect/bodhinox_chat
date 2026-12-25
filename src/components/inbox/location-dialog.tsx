"use client";

// Share a place in a WhatsApp chat (Meta's location message). Places sent often, like the shop,
// are saved and picked from a list; a new one takes a name, an address and the map point, which
// comes from a pasted Google Maps link or the browser's own location. The server checks every value again.
import { useState } from "react";
import { Check, ChevronLeft, ExternalLink, Loader2, LocateFixed, MapPin, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { loadPlaces, readMapPoint, storePlaces, type SavedPlace } from "./saved-places";

export interface SendLocationPayload {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

/** The form's values as a location, or which field is wrong. */
export function parseLocationForm(values: { name: string; address: string; latitude: string; longitude: string }):
  | { ok: true; location: SendLocationPayload }
  | { ok: false; field: "latitude" | "longitude" } {
  const latitude = Number(values.latitude.trim().replace(",", "."));
  const longitude = Number(values.longitude.trim().replace(",", "."));
  if (!values.latitude.trim() || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) return { ok: false, field: "latitude" };
  if (!values.longitude.trim() || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return { ok: false, field: "longitude" };
  const name = values.name.trim();
  const address = values.address.trim();
  return { ok: true, location: { latitude, longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) } };
}

interface LocationDialogProps {
  /** The workspace whose saved places are offered. */
  accountId: string | null | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSend: (location: SendLocationPayload) => void;
}

export function LocationDialog({ accountId, open, onOpenChange, onSend }: LocationDialogProps) {
  const t = useTranslations("Inbox.location");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {/* Mounted with the window, so each opening starts from the saved places. */}
        <PlacePicker
          accountId={accountId}
          onCancel={() => onOpenChange(false)}
          onSend={(location) => {
            onSend(location);
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

const EMPTY = { name: "", address: "", point: "" };
/** One row of a grouped list: a quiet card with hairlines between its rows. */
const GROUP = "divide-border border-border bg-muted/40 divide-y overflow-hidden rounded-xl border";
const FIELD = "h-11 rounded-none border-0 bg-transparent px-3 focus-visible:ring-0 dark:bg-transparent";
const ROW_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function PlacePicker({ accountId, onCancel, onSend }: Pick<LocationDialogProps, "accountId" | "onSend"> & { onCancel: () => void }) {
  const t = useTranslations("Inbox.location");
  const [places, setPlaces] = useState(() => loadPlaces(accountId));
  const [picked, setPicked] = useState<string | null>(places[0]?.id ?? null);
  const [adding, setAdding] = useState(places.length === 0);
  const [values, setValues] = useState(EMPTY);
  const [error, setError] = useState<"name" | "point" | null>(null);
  const [locating, setLocating] = useState(false);
  const point = readMapPoint(values.point);

  const set = (key: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>) => {
    setValues((prev) => ({ ...prev, [key]: event.target.value }));
    setError(null);
  };

  const locate = () => {
    if (!navigator.geolocation) {
      toast.error(t("locateUnsupported"));
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setValues((prev) => ({ ...prev, point: `${coords.latitude.toFixed(6)}, ${coords.longitude.toFixed(6)}` }));
        setError(null);
        setLocating(false);
      },
      () => {
        toast.error(t("locateFailed"));
        setLocating(false);
      },
      { timeout: 10_000 },
    );
  };

  /** The form as a location; marks the map point when there is none. */
  const readForm = (): SendLocationPayload | null => {
    const parsed = point && parseLocationForm({ name: values.name, address: values.address, ...point });
    if (parsed && parsed.ok) return parsed.location;
    setError("point");
    return null;
  };

  const save = () => {
    const location = readForm();
    if (!location) return;
    if (!location.name) {
      setError("name");
      return;
    }
    const place: SavedPlace = { ...location, name: location.name, id: crypto.randomUUID() };
    const next = [place, ...places];
    if (!storePlaces(accountId, next)) {
      toast.error(t("saveFailed"));
      return;
    }
    toast.success(t("saved"));
    setPlaces(loadPlaces(accountId));
    setPicked(place.id);
    setValues(EMPTY);
    setAdding(false);
  };

  const remove = (id: string) => {
    const next = places.filter((place) => place.id !== id);
    if (!storePlaces(accountId, next)) {
      toast.error(t("saveFailed"));
      return;
    }
    setPlaces(next);
    if (picked === id) setPicked(next[0]?.id ?? null);
    if (next.length === 0) setAdding(true);
  };

  const submit = () => {
    if (adding) {
      const location = readForm();
      if (location) onSend(location);
      return;
    }
    const place = places.find((item) => item.id === picked);
    if (place) onSend({ latitude: place.latitude, longitude: place.longitude, name: place.name, ...(place.address ? { address: place.address } : {}) });
  };

  return (
    <form
      className="min-w-0 space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {adding ? (
        <>
          {places.length > 0 && (
            <Button type="button" variant="ghost" size="sm" className="text-primary -ms-2 gap-1" onClick={() => setAdding(false)}>
              <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
              {t("savedPlaces")}
            </Button>
          )}
          <div className={GROUP}>
            <Input autoFocus value={values.name} maxLength={100} aria-label={t("name")} placeholder={t("name")} onChange={set("name")}
              aria-invalid={error === "name"} aria-describedby={error === "name" ? "location-error" : undefined} className={FIELD} />
            <Input value={values.address} maxLength={300} aria-label={t("address")} placeholder={t("address")} onChange={set("address")} className={FIELD} />
          </div>
          <div className={GROUP}>
            <Input value={values.point} maxLength={2000} dir="ltr" aria-label={t("point")} placeholder={t("point")} onChange={set("point")}
              aria-invalid={error === "point"} aria-describedby="location-hint" className={cn(FIELD, "rtl:text-end")} />
            <button type="button" onClick={locate} disabled={locating}
              className={cn("text-primary hover:bg-muted flex h-11 w-full items-center gap-2 px-3 text-sm transition-colors disabled:opacity-60", ROW_FOCUS)}>
              {locating ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <LocateFixed className="size-4" aria-hidden />}
              {t("useCurrent")}
            </button>
          </div>
          <div className="px-1 text-xs">
            {error && <p id="location-error" role="alert" className="text-destructive">{t(error === "name" ? "nameNeeded" : "pointError")}</p>}
            {point ? (
              <a href={`https://www.google.com/maps/search/?api=1&query=${point.latitude},${point.longitude}`} target="_blank" rel="noopener noreferrer"
                id="location-hint" className="text-primary inline-flex items-center gap-1 hover:underline">
                {t("checkOnMap")}
                <ExternalLink className="size-3" aria-hidden />
              </a>
            ) : (
              !error && <p id="location-hint" className="text-muted-foreground">{t("pointHint")}</p>
            )}
          </div>
        </>
      ) : (
        <>
          <ul aria-label={t("savedPlaces")} className={cn(GROUP, "slim-scroll max-h-72 overflow-y-auto")}>
            {places.map((place) => (
              <li key={place.id} className="flex items-center">
                <button type="button" aria-pressed={picked === place.id} onClick={() => setPicked(place.id)}
                  className={cn("hover:bg-muted flex min-h-14 min-w-0 flex-1 items-center gap-3 px-3 py-2 text-start transition-colors", ROW_FOCUS)}>
                  <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-red-500 text-white"><MapPin className="size-4" /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{place.name}</span>
                    {place.address && <span className="text-muted-foreground block truncate text-xs">{place.address}</span>}
                  </span>
                  {picked === place.id && <Check className="text-primary size-4 shrink-0" aria-hidden />}
                </button>
                <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive me-1.5"
                  aria-label={t("remove", { name: place.name })} title={t("remove", { name: place.name })} onClick={() => remove(place.id)}>
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </li>
            ))}
            <li>
              <button type="button" onClick={() => setAdding(true)}
                className={cn("text-primary hover:bg-muted flex h-11 w-full items-center gap-2 px-3 text-sm transition-colors", ROW_FOCUS)}>
                <Plus className="size-4" aria-hidden />
                {t("newPlace")}
              </button>
            </li>
          </ul>
          <p className="text-muted-foreground px-1 text-xs">{t("savedHint")}</p>
        </>
      )}
      <DialogFooter>
        {adding
          ? <Button type="button" variant="outline" onClick={save}>{t("save")}</Button>
          : <Button type="button" variant="outline" onClick={onCancel}>{t("cancel")}</Button>}
        <Button type="submit" disabled={!adding && !picked}>
          <MapPin className="h-4 w-4" aria-hidden />
          {t("send")}
        </Button>
      </DialogFooter>
    </form>
  );
}

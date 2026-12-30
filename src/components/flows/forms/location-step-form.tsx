"use client";

/**
 * Settings of the map pin step (send_location, A05, WhatsApp only): the point, a name and an address.
 * The point is typed or pasted as in the Inbox's Send a location window (a full Google Maps link, or
 * "17.4126, 78.4482"), so both places read the same input. Name and address may hold variables.
 */

import { useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";

import { parseLocationForm } from "@/components/inbox/location-dialog";
import { readMapPoint } from "@/components/inbox/saved-places";
import { Input } from "@/components/ui/input";
import { locationFromStep } from "@/lib/flows/location-step";
import type { BuilderNode } from "../shared";
import { FieldError, NextNodeRow, TextRow, useFieldIssue } from "./fields";

/** The typed point as the step stores it; both empty while it is not a point, so the validator asks for one. */
export function pointConfig(text: string): { latitude: number | ""; longitude: number | "" } {
  const point = readMapPoint(text);
  const parsed = point && parseLocationForm({ name: "", address: "", ...point });
  return parsed && parsed.ok
    ? { latitude: parsed.location.latitude, longitude: parsed.location.longitude }
    : { latitude: "", longitude: "" };
}

export function LocationStepForm({ node, allNodes, onUpdateConfig, t }: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const tl = useTranslations("Inbox.location");
  const id = useId();
  const cfg = node.config;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const place = locationFromStep({ latitude: cfg.latitude, longitude: cfg.longitude });
  const stored = place ? `${place.latitude}, ${place.longitude}` : "";
  // What was typed stays on screen while it still is what the step stores; after an undo the stored point shows.
  const [typed, setTyped] = useState<string | null>(null);
  const typedPoint = typed === null ? null : pointConfig(typed);
  const shown = typed !== null && typedPoint && (place ? typedPoint.latitude === place.latitude && typedPoint.longitude === place.longitude : typedPoint.latitude === "")
    ? typed : stored;
  const issue = useFieldIssue(node.node_key, "latitude");
  const error = shown.trim() && !place ? tl("pointError") : issue;
  const variables = { nodes: allNodes, currentKey: node.node_key };
  return (
    <>
      <div>
        <label htmlFor={`${id}-point`} className="mb-1 block text-xs text-muted-foreground">{tl("point")}</label>
        <Input
          id={`${id}-point`}
          dir="ltr"
          value={shown}
          maxLength={2000}
          onChange={(e) => { setTyped(e.target.value); onUpdateConfig(pointConfig(e.target.value)); }}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-${error ? "error" : "hint"}`}
          className="bg-muted rtl:text-end"
        />
        <FieldError id={`${id}-error`} message={error} />
        {place ? (
          <a id={`${id}-hint`} href={`https://www.google.com/maps/search/?api=1&query=${place.latitude},${place.longitude}`} target="_blank" rel="noopener noreferrer"
            className="mt-1 inline-flex items-center gap-1 rounded text-xs text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary">
            {tl("checkOnMap")}<ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">{tl("pointHint")}</p>
        )}
      </div>
      <TextRow label={tl("name")} value={text(cfg.name)} onChange={(name) => onUpdateConfig({ name })} variables={variables}
        error={useFieldIssue(node.node_key, "name")} />
      <TextRow label={tl("address")} value={text(cfg.address)} onChange={(address) => onUpdateConfig({ address })} variables={variables}
        error={useFieldIssue(node.node_key, "address")} />
      <NextNodeRow value={text(cfg.next_node_key)} allNodes={allNodes} currentKey={node.node_key}
        onChange={(v) => onUpdateConfig({ next_node_key: v })} label={t("advancesTo")} />
    </>
  );
}

"use client";

/**
 * v3.3-b (IG_FOLLOW_GATE_V2_ENABLED): the two choices of "Ask to follow", in the condition step and in quick automations:
 * do not ask a follower again for 30 days, and let people pass after a number of tries. While the switch is off, or not
 * known, only a choice already saved shows, so it can be seen and taken off.
 */

import { useId } from "react";
import { useTranslations } from "next-intl";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { followMaxTries } from "@/lib/flows/conditions";
import { FOLLOW_TRIES_MAX } from "@/lib/flows/types";
import { useFollowGateV2Enabled } from "../triggers/ig-post-picker";
import { FieldError } from "./fields";

const DEFAULT_TRIES = 2;
const tick = "flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-foreground pointer-coarse:min-h-11";
const help = "text-xs text-muted-foreground";

export function FollowGateOptions({ remember, tries, onRemember, onTries, error }: {
  remember: boolean;
  /** Undefined: never let people pass. 0 stands for an emptied box, which no check accepts. */
  tries: unknown;
  onRemember: (on: true | undefined) => void;
  onTries: (tries: number | undefined) => void;
  /** What the server refused (quick automations). */
  error?: string;
}) {
  const t = useTranslations("Flows.nodes.igProfile");
  const enabled = useFollowGateV2Enabled();
  const id = useId();
  const limited = tries !== undefined;
  const triesError = limited && followMaxTries({ follow_max_tries: tries }) === null ? t("badFollowTries", { max: FOLLOW_TRIES_MAX }) : error;
  if (enabled !== true && !remember && !limited) return null;
  return (
    <div className="space-y-2">
      {(enabled === true || remember) && (
        <div>
          <label className={tick}>
            <Checkbox checked={remember} aria-describedby={`${id}-remember-help`} onCheckedChange={(on) => onRemember(on === true ? true : undefined)} />
            {t("remember")}
          </label>
          <p id={`${id}-remember-help`} className={help}>{t("rememberHelp")}</p>
        </div>
      )}
      {(enabled === true || limited) && (
        <div className="space-y-2">
          <label className={tick}>
            <Checkbox checked={limited} aria-describedby={limited ? `${id}-tries-help` : undefined} onCheckedChange={(on) => onTries(on === true ? DEFAULT_TRIES : undefined)} />
            {t("sendAnyway")}
          </label>
          {limited && (
            <div>
              <label htmlFor={`${id}-tries`} className="mb-1 block text-xs text-muted-foreground">{t("tries")}</label>
              <Input id={`${id}-tries`} type="number" inputMode="numeric" min={1} max={FOLLOW_TRIES_MAX} required className="w-24 bg-muted"
                value={typeof tries === "number" && tries !== 0 ? tries : ""} aria-invalid={triesError ? true : undefined}
                aria-describedby={`${triesError ? `${id}-tries-error ` : ""}${id}-tries-help`} onChange={(e) => onTries(Number(e.target.value))} />
              <FieldError id={`${id}-tries-error`} message={triesError} />
              <p id={`${id}-tries-help`} className={`mt-1 ${help}`}>{t("triesHelp", { max: FOLLOW_TRIES_MAX })}</p>
            </div>
          )}
        </div>
      )}
      {enabled === false && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{t("followOptionsOff")}</p>}
    </div>
  );
}

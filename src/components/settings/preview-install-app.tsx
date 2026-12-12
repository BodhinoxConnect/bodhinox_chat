"use client";

// P4 UI preview (System B): Settings › Appearance, "Add to your phone's home screen". Uses the
// browser's beforeinstallprompt event when the browser offers it, otherwise shows the steps.
// System A must wire: a web app manifest (src/app/manifest.ts with name, icons, start_url
// /inbox, display standalone) and register the existing public/sw.js for install, so Chrome on
// Android fires beforeinstallprompt. Until then the event normally never fires and the steps show.

import { useEffect, useState } from "react";
import { Check, Download, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { PillChoice, PreviewCard } from "@/components/preview/preview-kit";

/** The non-standard Chrome install prompt event. */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type Platform = "android" | "iphone";

export function PreviewInstallAppCard() {
  const t = useTranslations("P4Preview.integrations");
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [platform, setPlatform] = useState<Platform>("android");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- installed state is known only in the browser
    if (window.matchMedia?.("(display-mode: standalone)").matches) setInstalled(true);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the phone type is known only in the browser
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) setPlatform("iphone");
    const onPrompt = (e: Event) => { e.preventDefault(); setPromptEvent(e as InstallPromptEvent); };
    const onInstalled = () => { setInstalled(true); setPromptEvent(null); };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const install = async () => {
    if (!promptEvent) { toast(t("install.useSteps")); return; }
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice.catch(() => null);
    setPromptEvent(null);
    if (choice?.outcome === "accepted") setInstalled(true);
  };

  return (
    <PreviewCard icon={Smartphone} title={t("install.title")} hint={t("install.hint")}
      action={installed ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <Check className="size-3.5" aria-hidden />{t("install.installed")}
        </span>
      ) : (
        <Button type="button" size="sm" className="min-h-11 rounded-full sm:min-h-8" onClick={() => void install()}>
          <Download className="size-3.5" aria-hidden />{t("install.button")}
        </Button>
      )}>
      <PillChoice<Platform> label={t("install.platform")} value={platform} onChange={setPlatform}
        options={[{ value: "android", label: t("install.android") }, { value: "iphone", label: t("install.iphone") }]} />
      <ol className="list-decimal space-y-1.5 pl-5 text-[13px] text-foreground marker:text-muted-foreground">
        {(["one", "two", "three"] as const).map((k) => <li key={k}>{t(`install.steps.${platform}.${k}`)}</li>)}
      </ol>
    </PreviewCard>
  );
}

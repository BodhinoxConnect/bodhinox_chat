"use client";

// v2.4-f: web form editor shell (/forms/web/<id>). A form of another workspace 404s at the API (RLS).

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Globe } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageLoading } from "@/components/ui/page-loading";
import { WebFormBuilder } from "@/components/web-forms/web-form-builder";
import { getWebForm, type WebForm } from "@/components/web-forms/web-form-api";

export default function WebFormEditorPage() {
  const params = useParams<{ id: string }>();
  // The web forms list opens a form on its responses with ?tab=responses.
  const onResponses = useSearchParams().get("tab") === "responses";
  const t = useTranslations("WebForms.builder");
  const canManage = useCan("edit-settings");
  const [loaded, setLoaded] = useState<{ id: string; form: WebForm | null; url: string } | null>(null);

  useEffect(() => {
    if (!params.id) return;
    const id = params.id;
    let cancelled = false;
    getWebForm(id)
      .then((hit) => { if (!cancelled) setLoaded({ id, form: hit?.form ?? null, url: hit?.url ?? "" }); })
      .catch(() => { if (!cancelled) setLoaded({ id, form: null, url: "" }); });
    return () => { cancelled = true; };
  }, [params.id]);

  if (!loaded || loaded.id !== params.id) return <PageLoading />;
  if (!loaded.form) {
    return (
      <EmptyState icon={Globe} title={t("notFound")} body={t("notFoundDesc")}
        action={<Link href="/forms/web" className={buttonVariants({ variant: "outline" })}>{t("back")}</Link>} />
    );
  }
  return <WebFormBuilder key={loaded.form.id} initialForm={loaded.form} url={loaded.url} canManage={canManage} initialTab={onResponses ? "responses" : "build"} />;
}

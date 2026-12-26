"use client";

/** What an import could not read or apply: product number, column, problem. Used for imports by hand and for the product sync. */
import { useTranslations } from "next-intl";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { PlatformImportView } from "./catalogue-api";

export function ImportProblems({ errors }: { errors: PlatformImportView["errors"] }) {
  const t = useTranslations("Commerce.catalogue.platform");
  const tc = useTranslations("Commerce.catalogue.csv");
  if (!errors.length) return null;
  const fieldName = (f: string) => (t.has(`fields.${f}`) ? t(`fields.${f}`) : tc.has(`fields.${f}`) ? tc(`fields.${f}`) : f);
  const codeName = (c: string) => (t.has(`codes.${c}`) ? t(`codes.${c}`) : tc.has(`codes.${c}`) ? tc(`codes.${c}`) : tc("codes.invalid"));
  return (
    <div className="overflow-x-auto rounded-xl bg-card">
      <Table>
        <TableHeader>
          <TableRow><TableHead>{t("colProduct")}</TableHead><TableHead>{tc("colColumn")}</TableHead><TableHead>{tc("colProblem")}</TableHead></TableRow>
        </TableHeader>
        <TableBody>
          {errors.map((e, i) => (
            <TableRow key={`${e.row}-${e.field}-${i}`}>
              <TableCell className="tabular-nums">{e.row}</TableCell>
              <TableCell>{fieldName(e.field)}</TableCell>
              <TableCell>{codeName(e.code)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

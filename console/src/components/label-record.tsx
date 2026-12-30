import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";

import { formatShortTime } from "../lib/words.ts";

type Props = Readonly<{
  record: {
    repository: string;
    issue: number;
    http_status: number | null;
    model: string | null;
    key_tail: string | null;
    updated_at: number;
  };
  word: string;
  /** 結果を目立たせるか */
  strong?: boolean;
  /** どちらで見立てたか。分からなければ空 */
  source?: string;
  /** 時刻とモデルの後に添えるもの */
  note?: string;
  children: ReactNode;
}>;

/** ラベル付けの記録の 1 行。Issue と結果、ラベル、細かい記録の順に並べる */
export function LabelRecord({
  record,
  word,
  strong = false,
  source = "",
  note = "",
  children,
}: Props) {
  const { http_status: status, model, key_tail: tail } = record;
  return (
    <li className="grid gap-2 py-4 not-first:border-t first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium wrap-anywhere">
          {record.repository}#{record.issue}
        </p>
        <Badge variant={strong ? "default" : "secondary"}>
          {status === null ? word : `${word}（${status}）`}
        </Badge>
      </div>
      {children}
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {formatShortTime(record.updated_at)}
        {source !== "" && `　${source}`}
        {model !== null && `　${model}`}
        {tail !== null && `（キー …${tail}）`}
        {note}
      </p>
    </li>
  );
}

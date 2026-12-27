import { ChevronRightIcon } from "lucide-react";

import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { type WorkCost, type Works, worksOf } from "../../../src/console/core/works.ts";
import { WORK_KINDS } from "../../../src/dispatch/core/session-work.ts";
import { formatCost } from "../lib/words.ts";
import { shown } from "./kpi-tiles.tsx";
import { GitHubLink } from "./results-card.tsx";

type Props = { works: readonly WorkCost[]; from: number; to: number };
type Kind = Works["kinds"][number];
type Work = Kind["works"][number];

const costOf = (cost: number | null): string => (cost === null ? "記録なし" : formatCost(cost));

export function WorkCosts({ works, from, to }: Readonly<Props>) {
  const { cost, kinds } = worksOf(works, from, to);
  const most = kinds[0]?.cost ?? 0;
  return (
    <Card>
      <CardContent className="grid gap-3">
        <div>
          <CardTitle>
            <h2>人と進めた作業の費用</h2>
          </CardTitle>
          <p className="text-3xl font-semibold tracking-tight">{shown(cost, formatCost)}</p>
          <p className="text-sm text-muted-foreground">API の料金での見積もり。請求額ではない</p>
        </div>
        {kinds.length === 0 ? (
          <p className="text-muted-foreground">この期間の記録はありません。</p>
        ) : (
          <div>
            {kinds.map((kind) => (
              <KindRow key={kind.kind} kind={kind} most={most} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function KindRow({ kind, most }: Readonly<{ kind: Kind; most: number }>) {
  const { cost, unrecorded, works } = kind;
  const width = cost === null || most === 0 ? 0 : (cost / most) * 100;
  return (
    <details className="group border-t">
      <summary className="grid cursor-pointer gap-1.5 py-3">
        <span className="flex items-baseline justify-between gap-3">
          <span>
            <ChevronRightIcon
              aria-hidden="true"
              className="mr-1 inline size-4 align-text-bottom text-muted-foreground group-open:rotate-90"
            />
            <span className="font-medium">
              {kind.kind === null ? "種類なし" : WORK_KINDS[kind.kind].name}
            </span>{" "}
            <span className="text-sm text-muted-foreground">
              {works.length} 件
              {cost !== null && unrecorded > 0 && `（うち記録なし ${unrecorded} 件）`}
            </span>
          </span>
          <span className="font-medium tabular-nums">{costOf(cost)}</span>
        </span>
        <svg className="h-1.5 w-full" aria-hidden="true">
          <rect className="fill-muted" width="100%" height="100%" rx="3" />
          <rect className="fill-chart" width={`${width}%`} height="100%" rx="3" />
        </svg>
      </summary>
      <ul className="grid gap-2 pb-3 text-sm">
        {works.map((work) => (
          <WorkRow key={`${work.repository} ${work.pr ?? work.title}`} work={work} />
        ))}
      </ul>
    </details>
  );
}

function WorkRow({ work }: Readonly<{ work: Work }>) {
  const { repository, title, pr, cost } = work;
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 wrap-anywhere">
        {title}
        {pr !== null && (
          <>
            {" "}
            <GitHubLink repository={repository} number={pr} />
          </>
        )}
      </span>
      <span className="shrink-0 tabular-nums">{costOf(cost)}</span>
    </li>
  );
}

import { XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { type Kpi, type KpiPull, kpiOf } from "../../../src/console/core/kpi.ts";
import type { DeployDay } from "../lib/api.ts";
import { formatDay, formatMinutes, formatRate, formatTimes } from "../lib/words.ts";
import { shown } from "./kpi-tiles.tsx";

const DAY = 24 * 60 * 60 * 1000;
const DAYS = 7;

const ROWS: readonly { title: string; of: (kpi: Kpi) => string }[] = [
  { title: "マージした PR", of: (kpi) => `${kpi.merged} 件` },
  { title: "自動マージ率", of: (kpi) => shown(kpi.auto_rate, formatRate) },
  { title: "着手からマージまで", of: (kpi) => shown(kpi.lead_mean, formatMinutes) },
  { title: "PR の突き返し", of: (kpi) => shown(kpi.returned_mean, formatTimes) },
];

type Props = { pulls: readonly KpiPull[]; now: number; day: DeployDay; onClose: () => void };

export function DeployComparison({ pulls, now, day, onClose }: Readonly<Props>) {
  const before = kpiOf(pulls, day.from - DAYS * DAY, day.from);
  const after = kpiOf(pulls, day.to, day.to + DAYS * DAY);
  const passed = Math.floor((now - day.to) / DAY);
  return (
    <Card>
      <CardContent className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>
            <h2>{formatDay(day.from)} の配布の前後</h2>
          </CardTitle>
          <Button variant="ghost" size="icon-sm" aria-label="閉じる" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        <table className="w-full table-fixed text-left">
          <thead>
            <tr className="align-bottom text-muted-foreground">
              <td className="w-2/5" />
              <th scope="col" className="py-2 pl-3 font-normal">
                前の {DAYS} 日
              </th>
              <th scope="col" className="py-2 pl-3 font-normal">
                後の {DAYS} 日
                {passed < DAYS && <span className="block text-xs">まだ {passed} 日分</span>}
              </th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map(({ title, of }) => (
              <tr key={title} className="border-t">
                <th scope="row" className="py-2 font-normal">
                  {title}
                </th>
                <td className="py-2 pl-3 font-medium tabular-nums">{of(before)}</td>
                <td className="py-2 pl-3 font-medium tabular-nums">{of(after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  );
}

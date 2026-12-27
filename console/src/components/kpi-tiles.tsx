import { Card, CardContent } from "@/components/ui/card";

import type { Kpi } from "../../../src/console/core/kpi.ts";
import { formatMinutes, formatRate, formatTimes } from "../lib/words.ts";

type Props = { now: Kpi; before: Kpi; days: number };

export function KpiTiles({ now, before, days }: Readonly<Props>) {
  return (
    <div className="grid gap-4 @2xl/main:grid-cols-3">
      <Tile
        title="自動マージ率"
        value={shown(now.auto_rate, formatRate)}
        note={`${now.merged} 件のうち ${now.auto} 件。うち、作るところから無人は ${now.alone} 件`}
        before={shown(before.auto_rate, formatRate)}
        days={days}
      />
      <Tile
        title="着手からマージまで"
        value={shown(now.lead_mean, formatMinutes)}
        note={`平均。真ん中の値は ${shown(now.lead_median, formatMinutes)}`}
        before={shown(before.lead_mean, formatMinutes)}
        days={days}
      />
      <Tile
        title="PR の突き返し"
        value={shown(now.returned_mean, formatTimes)}
        note={`1 件の平均。Pullfrog ${now.review_failed}・SonarQube ${now.sonar_failed}`}
        before={shown(before.returned_mean, formatTimes)}
        days={days}
      />
    </div>
  );
}

export const shown = (value: number | null, format: (value: number) => string): string =>
  value === null ? "—" : format(value);

type TileProps = { title: string; value: string; note: string; before: string; days: number };

function Tile({ title, value, note, before, days }: Readonly<TileProps>) {
  return (
    <Card>
      <CardContent className="grid gap-1">
        <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>
        <p className="text-3xl font-semibold tracking-tight">{value}</p>
        <p className="text-sm">{note}</p>
        <p className="text-sm text-muted-foreground">
          {before === "—" ? `前の ${days} 日は記録なし` : `前の ${days} 日は ${before}`}
        </p>
      </CardContent>
    </Card>
  );
}

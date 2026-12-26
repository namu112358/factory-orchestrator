import { TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription } from "@/components/ui/card";

import { type Mode, type Modes, needsCare, type Ports } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_NOW } from "../lib/words.ts";

const ORDER: readonly Mode[] = ["live", "shadow", "paused"];

type Props = { modes: Modes | undefined; ports: Ports | undefined };

/** shadcn/ui の dashboard-01 の SectionCards に倣う。読めていない数は 0 と書かない（問題が無いと読めるため） */
export function SummaryCards({ modes, ports }: Readonly<Props>) {
  const care = ports?.ports.filter(needsCare).length;
  return (
    <section aria-label="件数" className="grid grid-cols-2 gap-3 md:gap-4 @3xl/main:grid-cols-4">
      {ORDER.map((mode) => {
        const { Icon, tone } = MODE_LOOK[mode];
        return (
          <SummaryCard
            key={mode}
            label={MODE_NOW[mode]}
            count={modes?.repositories.filter((r) => r.mode === mode).length}
            unit="リポジトリ"
            mark={
              <Badge variant={tone} className="size-7 rounded-md p-0 [&>svg]:size-4!">
                <Icon />
              </Badge>
            }
          />
        );
      })}
      <SummaryCard
        label="要確認"
        count={care}
        unit="起動先"
        mark={
          <Badge
            variant={care === undefined || care === 0 ? "secondary" : "destructive"}
            className="size-7 rounded-md p-0 [&>svg]:size-4!"
          >
            <TriangleAlertIcon />
          </Badge>
        }
      />
    </section>
  );
}

type CardProps = { label: string; count: number | undefined; unit: string; mark: ReactNode };

function SummaryCard({ label, count, unit, mark }: Readonly<CardProps>) {
  return (
    <Card className="bg-linear-to-t from-primary/5 to-card py-4 dark:from-card">
      <CardContent className="grid gap-1 px-4 md:px-5">
        <div className="flex items-center justify-between gap-2">
          <CardDescription>{label}</CardDescription>
          {mark}
        </div>
        <p className="text-3xl leading-none font-semibold tabular-nums">
          {count ?? "—"}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">{unit}</span>
        </p>
      </CardContent>
    </Card>
  );
}

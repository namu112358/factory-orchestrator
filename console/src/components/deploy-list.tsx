import { cn } from "cn";

import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";

import type { DeployDay } from "../lib/api.ts";
import { formatClock, formatDay } from "../lib/words.ts";

type Props = {
  days: readonly DeployDay[];
  shown: number;
  onChoose: (from: number) => void;
};

export function DeployList({ days, shown, onChoose }: Readonly<Props>) {
  return (
    <section aria-labelledby="deploys" className="grid content-start gap-3">
      <h2 id="deploys" className="text-lg font-semibold">
        配布した日
        <span className="ml-2 text-sm font-normal text-muted-foreground">{days.length} 日</span>
      </h2>
      <Card className="gap-0 py-0">
        <ul>
          {days.map((day) => (
            <li key={day.from} className="not-first:border-t">
              <button
                type="button"
                aria-pressed={day.from === shown}
                onClick={() => onChoose(day.from)}
                className={cn(
                  "grid w-full gap-1 px-4 py-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                  day.from === shown ? "bg-primary/10 dark:bg-primary/40" : "hover:bg-muted/60",
                )}
              >
                <span className="flex items-baseline justify-between gap-2">
                  <span className="font-medium tabular-nums">{formatDay(day.from)}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {day.deploys.length > 1 && `${day.deploys.length} 回　`}
                    {formatClock(day.to)}
                  </span>
                </span>
                <DeploySigns day={day} />
              </button>
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

export function DeploySigns({ day }: Readonly<{ day: DeployDay }>) {
  if (!day.guides_changed && !day.returned) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {day.guides_changed && <Badge variant="outline">手順書も変わった</Badge>}
      {day.returned && <Badge variant="warning">前の版に戻した</Badge>}
    </span>
  );
}

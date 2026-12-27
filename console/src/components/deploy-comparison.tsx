import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import type { Comparison, DeployDay } from "../lib/api.ts";
import { formatClock, formatCost, formatDay, formatMinutes } from "../lib/words.ts";
import { DeploySigns } from "./deploy-list.tsx";

const DAY = 24 * 60 * 60 * 1000;
/** 配る commit のあるリポジトリ */
const SOURCE = "https://github.com/namu112358/factory-orchestrator";

const MEASURE_WORDS: Record<Comparison["measure"], { label: string; note: string }> = {
  stopped: { label: "止まった回", note: "起動できなかった・期限が切れた" },
  minutes: { label: "1 回の所要時間", note: "実装の回の真ん中の値" },
  cost: { label: "1 回の費用", note: "実装の回の真ん中の値" },
  troubled: { label: "問題のあった PR", note: "戻された・直しを生んだ自動の PR" },
};

/** どのものさしも、小さいほうがよい */
const VERDICTS = {
  few: { text: "記録が足りない", tone: null },
  open: { text: "結果がまだ変わりうる", tone: null },
  same: { text: "差があるとは言えない", tone: null },
  up: { text: "増えた", tone: "warning" },
  down: { text: "減った", tone: "success" },
} as const;

type Props = { day: DeployDay; windowDays: number; now: number };

export function DeployComparison({ day, windowDays, now }: Readonly<Props>) {
  const passed = (now - day.to) / DAY;
  return (
    <Card>
      <CardContent className="grid gap-4">
        <div className="grid gap-2">
          <CardTitle>
            <h2>{formatDay(day.from)} の配布の前後</h2>
          </CardTitle>
          <DeploySigns day={day} />
          <Commits day={day} />
        </div>
        <table className="w-full text-left">
          <thead>
            <tr className="align-bottom text-muted-foreground">
              <td />
              <th scope="col" className="py-2 pl-3 font-normal">
                前の {windowDays} 日
              </th>
              <th scope="col" className="py-2 pl-3 font-normal">
                後の {windowDays} 日
                {passed < windowDays && (
                  <span className="block text-xs">まだ {Math.floor(passed)} 日分</span>
                )}
              </th>
              <th scope="col" className="py-2 pl-3 font-normal">
                変化
              </th>
            </tr>
          </thead>
          <tbody>
            {day.comparisons.map((comparison) => (
              <Row key={comparison.measure} comparison={comparison} />
            ))}
          </tbody>
        </table>
        {day.others > 0 && (
          <p className="text-xs text-muted-foreground">
            前後 {windowDays} 日の間に、ほかにも {day.others}{" "}
            回配っています。差があっても、この日の配布のためとは限りません。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function Row({ comparison }: Readonly<{ comparison: Comparison }>) {
  const { label, note } = MEASURE_WORDS[comparison.measure];
  const { text, tone } = VERDICTS[comparison.verdict];
  return (
    <tr className="border-t align-top">
      <th scope="row" className="py-2 font-normal">
        {label}
        <span className="block text-xs text-muted-foreground">{note}</span>
      </th>
      <Side {...sideOf(comparison, comparison.before)} />
      <Side {...sideOf(comparison, comparison.after)} />
      <td className="py-2 pl-3">
        {tone === null ? (
          <span className="text-muted-foreground">{text}</span>
        ) : (
          <Badge variant={tone}>{text}</Badge>
        )}
      </td>
    </tr>
  );
}

type Shown = { value: string; of: string };

function sideOf({ measure }: Comparison, side: Comparison["before"]): Shown {
  if (side.total === 0) return { value: "—", of: "記録なし" };
  if ("hit" in side) {
    const unit = measure === "stopped" ? "回" : "件";
    return { value: `${side.hit} ${unit}`, of: `${side.total} ${unit}中` };
  }
  const format = measure === "cost" ? formatCost : formatMinutes;
  return { value: side.value === null ? "—" : format(side.value), of: `${side.total} 回` };
}

function Side({ value, of }: Readonly<Shown>) {
  return (
    <td className="py-2 pl-3 font-medium tabular-nums">
      {value}
      <span className="block text-xs font-normal text-muted-foreground">{of}</span>
    </td>
  );
}

/** 前の版に戻した配布では差分の向きが逆で、値だけを変えた配布では commit が同じで、比較の画面に何も出ない */
function sourceOf(day: DeployDay): { href: string; text: string } | null {
  const last = day.deploys.at(-1)?.sha ?? null;
  if (last === null) return null;
  const { before_sha, returned } = day;
  return before_sha === null || before_sha === last || returned
    ? { href: `${SOURCE}/commit/${last}`, text: `commit ${last.slice(0, 7)}` }
    : { href: `${SOURCE}/compare/${before_sha}...${last}`, text: "入った PR と差分" };
}

function Commits({ day }: Readonly<{ day: DeployDay }>) {
  const source = sourceOf(day);
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {day.deploys.map(({ at }) => formatClock(at)).join("・")}
      </span>
      {source !== null && (
        <a
          href={source.href}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-foreground underline underline-offset-4"
        >
          {source.text}
        </a>
      )}
    </p>
  );
}

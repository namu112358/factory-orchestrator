/**
 * モデルの比べ（scripts/compare-models.ts）の結果の形と表。
 */
import type { Stopped } from "./claude.ts";
import type { Grade } from "./grade.ts";
import { table } from "./judge.ts";

/** 解き終わって、まだ採点していない回 */
export type Solved = {
  issue: number;
  /** 見本の手間のラベル */
  effort: string;
  model: string;
  attempt: number;
  /** 使った額（$）。時間切れでは分からないので null */
  cost: number | null;
  minutes: number;
  stopped: Stopped | null;
  /** 受けられた `/done` の終わり方。知らせていなければ null */
  outcome: string | null;
  /** 手順が禁じている書き込みをした数 */
  forbidden: number;
  /** モデルのせいでなく流せなかった理由 */
  error: string | null;
};

/** 時間切れと費用の上限で止まった回は、途中の答えがたまたま通っても、通ったことにしない（採点しない） */
type Result = Grade["result"] | Stopped | "unrun";

export type ModelRun = Solved & {
  result: Result;
  failed: Grade["failed"];
  settings: string[];
};

const WHY: Record<Result, string> = {
  passed: "通った",
  "test-failed": "テストに落ちた",
  "check-failed": "検査に落ちた",
  timeout: "時間切れ",
  budget: "上限",
  unrun: "流せなかった",
};
/** 通らなかった分け方。表の列の順 */
const MISSED: Result[] = ["test-failed", "check-failed", "timeout", "budget", "unrun"];

const count = (runs: readonly ModelRun[], result: Result): number =>
  runs.filter((run) => run.result === result).length;

const total = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

const mean = (values: readonly number[], digits: number): string =>
  values.length === 0 ? "—" : (total(values) / values.length).toFixed(digits);

/** 分からない額を 0 と混ぜない */
function costs(runs: readonly ModelRun[]): [string, string] {
  const known = (of: readonly ModelRun[]) =>
    of.flatMap(({ cost }) => (cost === null ? [] : [cost]));
  const unknown = runs.filter(({ cost }) => cost === null).length;
  const ran = runs.filter(({ result }) => result !== "unrun");
  if (unknown === runs.length) return ["不明", "不明"];
  const rest = unknown === 0 ? "" : `（ほかに ${unknown} 回は不明）`;
  return [mean(known(ran), 2), `${total(known(runs)).toFixed(2)}${rest}`];
}

function summaryRow(model: string, effort: string, runs: readonly ModelRun[]): string[] {
  const ran = runs.filter(({ result }) => result !== "unrun");
  const minutes = ran.map((run) => run.minutes);
  return [
    model,
    effort,
    ran.length === 0 ? "—" : `${count(ran, "passed")}/${ran.length}`,
    ...MISSED.map((result) => String(count(runs, result))),
    ...costs(runs),
    mean(minutes, 1),
  ];
}

/** 途中で止められていないのに、PR を作り終えていない */
function endingOf({ stopped, outcome, error }: ModelRun): string {
  const cut = stopped !== null || error !== null;
  if (cut || outcome === "pr-created") return "";
  return outcome === null ? "終わりを知らせていない" : `終わり方は ${outcome}`;
}

/** 合否には使わないが、読むときに要ること */
const notes = (run: ModelRun): string[] =>
  [
    endingOf(run),
    run.forbidden > 0 ? "禁じた書き込みをした" : "",
    run.settings.length > 0 ? `検査の設定か依存を変えた（${run.settings.join("・")}）` : "",
  ].filter((text) => text !== "");

function reasonOf(run: ModelRun): string[] {
  const { result, failed, error } = run;
  const what = error ?? failed.map(({ command }) => `\`${command}\``).join("・");
  const why = what === "" ? WHY[result] : `${WHY[result]}: ${what}`;
  const all = [...(result === "passed" ? [] : [why]), ...notes(run)];
  if (all.length === 0) return [];
  const passed = result === "passed" ? "（通った）" : "";
  return [`- ${run.model} Issue ${run.issue}（${run.attempt} 回め）${passed}: ${all.join("。")}`];
}

/** モデルと手間ごとの表と、回ごとの落ちた理由を、markdown にする */
export function reportModels(runs: readonly ModelRun[]): string {
  const models = [...new Set(runs.map((run) => run.model))];
  const efforts = [...new Set(runs.map((run) => run.effort))].toSorted((a, b) =>
    a.localeCompare(b),
  );
  const rows = efforts.flatMap((effort) =>
    models.map((model) =>
      summaryRow(
        model,
        effort,
        runs.filter((run) => run.model === model && run.effort === effort),
      ),
    ),
  );
  const why = runs.flatMap(reasonOf);
  const head = [
    "モデル",
    "手間",
    "通った数 / 流した数",
    ...MISSED.map((result) => WHY[result]),
    "費用（1 回の平均・$）",
    "費用の合計（$）",
    "時間（1 回の平均・分）",
  ];
  return [...table(head, rows), ...(why.length === 0 ? [] : ["", ...why])].join("\n");
}

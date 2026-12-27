/** マージした PR の 1 件（数え方は docs/design/console.md の「ダッシュボード」） */
export type KpiPull = {
  repository: string;
  at: number;
  /** 人がマージも承認もせずに入った */
  auto: boolean;
  /** 自動の回が作った（人と対話して作った PR は false） */
  unattended: boolean;
  /** 着手からマージまで（分）。着手が分からなければ null */
  lead: number | null;
  review_failed: number;
  sonar_failed: number;
  /** 突き返された commit の数 */
  returned: number;
  /** 戻された・直しを生んだ */
  troubled: boolean;
};

const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

function median(values: readonly number[]): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  return mean(sorted.slice(Math.ceil(sorted.length / 2) - 1, Math.floor(sorted.length / 2) + 1));
}

/** from から to の前までにマージした PR をまとめる */
export function kpiOf(pulls: readonly KpiPull[], from: number, to: number) {
  const shown = pulls.filter(({ at }) => from <= at && at < to);
  const leads = shown.flatMap(({ lead }) => (lead === null ? [] : [lead]));
  const total = (of: (pull: KpiPull) => number) => shown.reduce((sum, pull) => sum + of(pull), 0);
  const count = (hit: (pull: KpiPull) => boolean) => shown.filter(hit).length;
  const auto = count((pull) => pull.auto);
  return {
    merged: shown.length,
    auto,
    /** 作るところからマージまで、人が入っていない */
    alone: count((pull) => pull.auto && pull.unattended),
    auto_rate: shown.length === 0 ? null : auto / shown.length,
    lead_mean: mean(leads),
    lead_median: median(leads),
    returned_mean: mean(shown.map(({ returned }) => returned)),
    review_failed: total((pull) => pull.review_failed),
    sonar_failed: total((pull) => pull.sonar_failed),
    troubled: count((pull) => pull.troubled),
  };
}
export type Kpi = ReturnType<typeof kpiOf>;

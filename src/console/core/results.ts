/** マージした PR の 1 行（列の読み方は queries/pull-ledger.sql） */
export type LedgerPull = {
  pr: number;
  issue: number | null;
  merged_at: number;
  driver: "auto" | "other";
  job: string | null;
  risk: string | null;
  effort: string | null;
  cost_usd: number | null;
  tokens: number | null;
  cached_tokens: number | null;
  missing_runs: number;
  fix_runs: number;
  reverted: boolean;
  caused_fix: boolean;
  settled: boolean;
};

const count = (pulls: readonly LedgerPull[], hit: (pull: LedgerPull) => boolean): number =>
  pulls.filter(hit).length;

/** 費用の記録が無い PR を 0 ドルと数えると平均が安く見えるので、記録のある PR だけで割り、その数を添える */
export function summaryOf(all: readonly LedgerPull[], driver: LedgerPull["driver"]) {
  const pulls = all.filter((pull) => pull.driver === driver);
  const costs = pulls.flatMap(({ cost_usd }) => (cost_usd === null ? [] : [cost_usd]));
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  return {
    merged: pulls.length,
    costed: costs.length,
    /** 費用の一部が欠けていて、実際はもっと高い PR */
    partial: count(pulls, (pull) => pull.cost_usd !== null && pull.missing_runs > 0),
    average_usd: costs.length === 0 ? null : total / costs.length,
    /** 直しの回は自動の回だけにある。人と進めた PR の 0 は、直さなかったとは読めない */
    fix_runs: driver === "auto" ? pulls.reduce((sum, { fix_runs }) => sum + fix_runs, 0) : null,
    reverted: count(pulls, (pull) => pull.reverted),
    caused_fix: count(pulls, (pull) => pull.caused_fix),
    unsettled: count(pulls, (pull) => !pull.settled),
  };
}

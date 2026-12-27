import assert from "node:assert/strict";
import { it } from "node:test";

import { type LedgerPull, summaryOf } from "../../src/console/core/results.ts";

const pull = (over: Partial<LedgerPull>): LedgerPull => ({
  pr: 1,
  issue: null,
  merged_at: 0,
  driver: "auto",
  job: null,
  risk: null,
  effort: null,
  cost_usd: null,
  tokens: null,
  cached_tokens: null,
  missing_runs: 0,
  fix_runs: 0,
  reverted: false,
  caused_fix: false,
  settled: true,
  ...over,
});

it("作り手ごとに数え、費用の平均は記録のある PR だけで出す", () => {
  const pulls = [
    pull({ cost_usd: 2, fix_runs: 2, caused_fix: true }),
    pull({ cost_usd: 4, missing_runs: 1, settled: false }),
    // 費用の記録が 1 つも無い PR は、平均が「以上」になる理由にならない
    pull({ missing_runs: 1 }),
    pull({ driver: "other", reverted: true }),
  ];
  assert.deepEqual(summaryOf(pulls, "auto"), {
    merged: 3,
    costed: 2,
    partial: 1,
    average_usd: 3,
    fix_runs: 2,
    reverted: 0,
    caused_fix: 1,
    unsettled: 1,
  });
  assert.deepEqual(summaryOf(pulls, "other"), {
    merged: 1,
    costed: 0,
    partial: 0,
    average_usd: null,
    fix_runs: null,
    reverted: 1,
    caused_fix: 0,
    unsettled: 0,
  });
});

import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { CHECK_NAME, summaryOf, TITLE, type Verdict } from "../../github/core/merge-protections.ts";
import { read, text } from "../../github/core/schema.ts";

/** 満たしていないときの出し分けは Mergify と同じ。判定できないときは通さない */
const STATUS = {
  met: { status: "completed", conclusion: "success" },
  none: { status: "completed", conclusion: "neutral" },
  waiting: { status: "in_progress", conclusion: undefined },
  unmet: { status: "completed", conclusion: "failure" },
  unknown: { status: "completed", conclusion: "failure" },
} as const satisfies Record<Verdict["outcome"], object>;

export const protectionsCheckRun = (sha: string, verdict: Verdict) => ({
  name: CHECK_NAME,
  head_sha: sha,
  ...STATUS[verdict.outcome],
  output: { title: TITLE[verdict.outcome], summary: summaryOf(verdict) || TITLE[verdict.outcome] },
});

const runsShape = record({
  check_runs: v.array(
    record({
      name: text,
      status: text,
      conclusion: text,
      app: record({ id: v.nullable(v.number()) }),
      output: record({ summary: text }),
    }),
  ),
});

/** `GET /check-runs` の答え（App ごとに最新の 1 件）の、この App の答えが同じか。読めなければ、違うとみなして書き直す */
export function sameAnswer(json: unknown, appId: string | undefined, verdict: Verdict): boolean {
  const mine = read(runsShape, json)?.check_runs.find(
    (run) => run.name === CHECK_NAME && String(run.app.id) === appId,
  );
  const now = protectionsCheckRun("", verdict);
  return (
    mine?.status === now.status &&
    mine.conclusion === (now.conclusion ?? null) &&
    mine.output.summary === now.output.summary
  );
}

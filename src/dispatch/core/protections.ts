import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { CHECK_NAME, summaryOf, TITLE, type Verdict } from "../../github/core/merge-protections.ts";
import { isProtectionsCheckRequest } from "../../github/core/protections-check.ts";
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

type Answer = v.InferOutput<typeof runsShape>["check_runs"][number];

/** `GET /check-runs` の答え（App ごとに最新の 1 件）の、この App の答え。無ければ undefined */
export const answerIn = (json: unknown, appId: string | undefined): Answer | undefined =>
  read(runsShape, json)?.check_runs.find(
    (run) => run.name === CHECK_NAME && String(run.app.id) === appId,
  );

export function sameAnswer(mine: Answer | undefined, verdict: Verdict): boolean {
  const now = protectionsCheckRun("", verdict);
  return (
    mine?.status === now.status &&
    mine.conclusion === (now.conclusion ?? null) &&
    mine.output.summary === now.output.summary
  );
}

const shaOf = ({ body }: { body: unknown }): string | null =>
  isProtectionsCheckRequest(body) ? body.sha : null;

/**
 * まとめて受けた頼みを分ける。now: 今受けるもの（commit の判定は最初の 1 つだけを、ほかの種類の後に）・dropped: 受け取って捨てるもの・
 * later: 積み直す commit
 */
export function splitChecks<M extends { body: unknown }>(messages: readonly M[]) {
  const asked = messages.filter((m) => shaOf(m) !== null);
  const first = asked.slice(0, 1);
  const shas = new Set(asked.flatMap((m) => shaOf(m) ?? []));
  return {
    now: [...messages.filter((m) => shaOf(m) === null), ...first],
    dropped: asked.slice(1),
    later: [...shas].slice(1),
  };
}

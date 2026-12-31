import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import {
  type ChecksPassedRequest,
  isChecksPassedRequest,
} from "../../github/core/checks-passed.ts";
import { CHECK_NAME, summaryOf, TITLE, type Verdict } from "../../github/core/merge-protections.ts";
import {
  isProtectionsCheckRequest,
  type ProtectionsCheckRequest,
} from "../../github/core/protections-check.ts";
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
export const answerIn = (
  json: unknown,
  appId: string | undefined,
  name: string,
): Answer | undefined =>
  read(runsShape, json)?.check_runs.find(
    (run) => run.name === name && String(run.app.id) === appId,
  );

export type Run = { status: string; conclusion: string | undefined; output: { summary: string } };

export const sameRun = (mine: Answer | undefined, now: Run): boolean =>
  mine?.status === now.status &&
  mine.conclusion === (now.conclusion ?? null) &&
  mine.output.summary === now.output.summary;

/** GitHub を何度も読む、commit ごとの判定の頼み */
export type CommitRequest = (ProtectionsCheckRequest | ChecksPassedRequest) & { sha: string };

function commitRequestOf({ body }: { body: unknown }): CommitRequest | null {
  if (!isProtectionsCheckRequest(body) && !isChecksPassedRequest(body)) return null;
  const { kind, sha } = body;
  return sha === null ? null : { kind, sha };
}

/**
 * まとめて受けた頼みを分ける。now: 今受けるもの（commit の判定は最初の 1 つだけを、ほかの種類の後に）・dropped: 受け取って捨てるもの・
 * later: 積み直す判定（同じ種類の同じ commit は 1 つにする）
 */
export function splitChecks<M extends { body: unknown }>(messages: readonly M[]) {
  const asked = messages.filter((m) => commitRequestOf(m) !== null);
  const requests = asked.flatMap((m) => commitRequestOf(m) ?? []);
  const each = new Map(requests.map((r) => [`${r.kind} ${r.sha}`, r]));
  return {
    now: [...messages.filter((m) => commitRequestOf(m) === null), ...asked.slice(0, 1)],
    dropped: asked.slice(1),
    later: [...each.values()].slice(1),
  };
}

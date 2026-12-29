import { isShadow } from "../director/contract.ts";
import type { Assessment } from "../flow/core/assessment.ts";
import {
  isFinished,
  type LabelRunResult,
  type LabelSettings,
  labelsToAdd,
  type OpenIssue,
  openIssueOf,
  storedAnswer,
} from "./core/issue-label.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { type Asked, noteAsked, noteLabelRun, readLabelRun } from "./issue-label-store.ts";
import { fetchIssue } from "./label-ask.ts";

/** 1 つの Issue のラベル付けの、どちら（Routine・Claude API）で選んでも同じ所: Issue を読む・選んだものを付ける・記録する */

export type Run = {
  env: Env;
  d: Deps;
  issue: number;
  attempts: number;
  settings: LabelSettings;
};

/** result: 受け直す間の記録（GitHub・Claude API の失敗なら retry、Routine を待つなら waiting） */
export type Stop =
  | { kind: "end" }
  | {
      kind: "retry";
      delaySeconds: number;
      httpStatus: number | null;
      result?: "waiting";
    };
export type Step<T> = { value: T } | { stop: Stop };

export const END: Stop = { kind: "end" };

export async function finish(
  run: Run,
  result: LabelRunResult,
  httpStatus: number | null = null,
): Promise<Stop> {
  await noteLabelRun(run.env, { issue: run.issue, now: run.d.now() }, { result, httpStatus });
  return END;
}

/** もう選ばれていて、まだ付け終えていなければ、それ */
export async function chosenBefore({ env, issue }: Run): Promise<Step<Assessment>> {
  const row = await readLabelRun(env, issue);
  const kept = row === null || isFinished(row.result) ? null : storedAnswer(row.labels);
  return kept === null ? { stop: END } : { value: kept };
}

/** 聞いた結果を残し、otherwise を返す。先にほかの答えが選ばれていれば、そちらで続ける */
export async function settle(
  run: Run,
  asked: Asked,
  otherwise: Step<Assessment>,
): Promise<Step<Assessment>> {
  const at = { issue: run.issue, now: run.d.now() };
  return (await noteAsked(run.env, at, asked)) ? otherwise : chosenBefore(run);
}

/** 上限・サーバーの誤りは受け直し、ほかの失敗（消えた Issue・権限の不足）は、受け直しても同じなのであきらめる */
async function githubStop(
  run: Run,
  { verdict, status }: Awaited<ReturnType<typeof githubCall>>,
): Promise<Stop | null> {
  if (verdict.kind === "ok") return null;
  if (verdict.kind === "retry") return { ...verdict, httpStatus: status };
  return await finish(run, "gave-up", status);
}

/** json: GitHub の答えのまま（書いた人を読む） */
type ReadIssue = { issue: OpenIssue | null; json: unknown };

export async function readIssue(run: Run): Promise<Step<ReadIssue>> {
  const call = await fetchIssue(run.env, run.d, run.issue, run.attempts);
  const stop = await githubStop(run, call);
  return stop === null ? { value: { issue: openIssueOf(call.body), json: call.body } } : { stop };
}

async function addLabels(run: Run, labels: string[]): Promise<Stop> {
  const { env, d } = run;
  const token = await writeTokenFor(env, d, "issue");
  if (token === undefined) throw new Error("GitHub に書くトークンがありません");
  const { client, repo } = writeClient(env, token, d);
  const call = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...repo,
        issue_number: run.issue,
        labels,
      }),
    run.attempts,
  );
  const stop = await githubStop(run, call);
  if (stop !== null) return stop;
  await noteLabelRun(env, { issue: run.issue, now: d.now() }, { result: "written", added: labels });
  return END;
}

/** 聞いている間に人やリファインメントの回が付けていることがあるので、書く直前にもう一度読み、無い種類だけに付ける */
export async function apply(run: Run, chosen: Assessment): Promise<Stop> {
  if (!run.settings.write || isShadow(run.env.DIRECTOR_MODE)) return finish(run, "recorded");
  const now = await readIssue(run);
  if ("stop" in now) return now.stop;
  const { issue } = now.value;
  // 聞いている間に閉じた
  if (issue === null) return finish(run, "recorded");
  const labels = labelsToAdd(chosen, issue.labels);
  return labels.length === 0 ? finish(run, "unchanged") : addLabels(run, labels);
}

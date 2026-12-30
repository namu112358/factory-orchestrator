import type { GithubClient } from "../github/client.ts";
import { chosenMergeMode, repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { type GithubVerdict, writeResult, type WriteResult } from "./core/dispatch.ts";
import {
  assigned,
  awaitingReview,
  type PeopleRequest,
  peopleStep,
  pullPeople,
  type ReviewRecord,
  reviewSettled,
  reviewStep,
  type ReviewStep,
} from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { writeTarget } from "./issue-write.ts";

type Target = {
  client: GithubClient;
  repo: { owner: string; repo: string };
  issue: number;
  pr: number;
  attempts: number;
};

type Row = {
  kind: "assignee" | "reviewer";
  login: string | null;
  result: WriteResult | "skipped";
  reason: string | null;
  httpStatus: number | null;
};

/**
 * AI が作った PR に回の持ち主を担当者として足し、危険度の高い Issue か、区分で Approve を待つ PR ならレビューを頼む（core/pull-people.ts の peopleStep）。
 * pull は、さっき読んだ PR の答え。結果は D1 の pull_people_writes に残す。一時的な失敗があれば、受け直す遅れ（秒）を返す
 * （受け直しても、もう付いている担当者・頼んであるレビューは頼み直さない）
 */
export async function settlePeople(
  env: Env,
  d: Deps,
  target: Target,
  { request, pull }: { request: PeopleRequest; pull: unknown },
): Promise<number | null> {
  const people = pullPeople(pull, chosenMergeMode(env));
  if (people === null) return null;
  const step = peopleStep(request, people);
  const rows: Row[] = [];
  const verdicts: GithubVerdict[] = [];
  if (step.assign !== null) {
    const assignment = await addAssignee(d, target, step.assign);
    verdicts.push(assignment.verdict);
    rows.push(assignment.row);
  }
  if (step.review !== null) {
    const review = await requestReview(d, target, step.review);
    if (review.verdict) verdicts.push(review.verdict);
    rows.push(review.row);
  }
  for (const row of rows) await recordPeople(env, target, row, d.now());
  const retry = verdicts.find((v) => v.kind === "retry");
  return retry?.kind === "retry" && rows.some((r) => r.result === "retry")
    ? retry.delaySeconds
    : null;
}

const OK: GithubVerdict = { kind: "ok" };

/**
 * 変えさせないファイルで人の Approve を待つ PR のレビューを、回の持ち主に 1 回だけ頼む。担当者は、人が外したものを戻さないように
 * 足さない。答えは、受け直すかどうか（頼めなかったことは D1 に残る）
 */
export async function askReviewOnce(
  env: Env,
  d: Deps,
  { issue, pr, attempts }: Pick<Target, "issue" | "pr" | "attempts">,
): Promise<GithubVerdict> {
  if (await askedBefore(env, issue, pr)) return OK;
  const found = await writeTarget(env, d, "pull");
  if (found === null) return { kind: "fatal" };
  const target = { ...found, issue, pr, attempts };
  const { client, repo } = found;
  const read = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...repo, pull_number: pr }),
    attempts,
  );
  if (read.verdict.kind !== "ok") return read.verdict;
  return awaitingReview(read.body) ? await askOwner(env, d, target, read.body) : OK;
}

async function askOwner(env: Env, d: Deps, target: Target, pull: unknown): Promise<GithubVerdict> {
  const people = pullPeople(pull, chosenMergeMode(env));
  if (people === null) return OK;
  const { runOwner } = await directorOf(env).issueOwners(target.issue);
  const { row, verdict } = await requestReview(d, target, reviewStep(runOwner, people));
  await recordPeople(env, target, row, d.now());
  return verdict ?? OK;
}

/** 記録を読めなければ、重ねて頼まないように、頼んだとみなす（毎時の判定し直しが、また聞く） */
async function askedBefore(env: Env, issue: number, pr: number): Promise<boolean> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT result, http_status AS httpStatus FROM pull_people_writes
       WHERE repository = ? AND issue = ? AND pr = ? AND kind = 'reviewer'`,
    )
      .bind(repositoryOf(env), issue, pr)
      .all<ReviewRecord>();
    return reviewSettled(results);
  } catch (error) {
    console.error("レビューを頼んだ記録を D1 から読めませんでした", { issue, pr }, error);
    return true;
  }
}

/** 足せない人は、GitHub が黙って外して 2xx を返すので、答えに本人がいるかまで見る */
async function addAssignee(
  d: Deps,
  target: Target,
  login: string,
): Promise<{ row: Row; verdict: GithubVerdict }> {
  const call = await githubCall(
    d,
    () =>
      target.client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
        ...target.repo,
        issue_number: target.pr,
        assignees: [login],
      }),
    target.attempts,
  );
  const missing = call.verdict.kind === "ok" && !assigned(call.body, login);
  return {
    row: {
      kind: "assignee",
      login,
      result: missing ? "gave-up" : writeResult(call.verdict, "written", target.attempts),
      reason: missing ? "not-assignable" : null,
      httpStatus: call.status,
    },
    verdict: call.verdict,
  };
}

async function requestReview(
  d: Deps,
  target: Target,
  step: ReviewStep,
): Promise<{ row: Row; verdict: GithubVerdict | null }> {
  if (step.kind === "skip") {
    console.warn("AI が作った PR にレビューを頼めません", { pr: target.pr, reason: step.reason });
    const login = null;
    return {
      row: { kind: "reviewer", login, result: "skipped", reason: step.reason, httpStatus: null },
      verdict: null,
    };
  }
  const { login } = step;
  if (step.kind === "requested") {
    return {
      row: { kind: "reviewer", login, result: "unchanged", reason: null, httpStatus: null },
      verdict: null,
    };
  }
  const call = await githubCall(
    d,
    () =>
      target.client.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", {
        ...target.repo,
        pull_number: target.pr,
        reviewers: [login],
      }),
    target.attempts,
  );
  const result = writeResult(call.verdict, "written", target.attempts);
  return {
    row: { kind: "reviewer", login, result, reason: null, httpStatus: call.status },
    verdict: call.verdict,
  };
}

/** `/done` で AI の PR を作ったときに担当者を足した結果を残す（作るのは 1 回なので、受け直さない） */
export async function recordAssignment(
  env: Env,
  d: Pick<Deps, "now">,
  pull: { issue: number; pr: number; assignee: string },
  assignment: { status: number; assigned: boolean },
): Promise<void> {
  const ok = assignment.status >= 200 && assignment.status < 300;
  if (!assignment.assigned)
    console.warn("AI が作った PR に担当者を足せませんでした", pull, assignment.status);
  const row: Row = {
    kind: "assignee",
    login: pull.assignee,
    result: assignment.assigned ? "written" : "gave-up",
    reason: ok && !assignment.assigned ? "not-assignable" : null,
    httpStatus: assignment.status === 0 ? null : assignment.status,
  };
  await recordPeople(env, { ...pull, attempts: 1 }, row, d.now());
}

/** 残せなくても、写しの受け手は止めない（ログに残すだけ） */
async function recordPeople(
  env: Env,
  target: Pick<Target, "issue" | "pr" | "attempts">,
  row: Row,
  at: number,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO pull_people_writes
         (repository, id, issue, pr, kind, login, result, reason, http_status, attempts, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        repositoryOf(env),
        crypto.randomUUID(),
        target.issue,
        target.pr,
        row.kind,
        row.login,
        row.result,
        row.reason,
        row.httpStatus,
        target.attempts,
        at,
      )
      .run();
  } catch (error) {
    console.error("担当者・レビューの結果を D1 に残せませんでした", row.kind, target.issue, error);
  }
}

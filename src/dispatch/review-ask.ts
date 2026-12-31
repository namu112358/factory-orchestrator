import { chosenApprovalMode, repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import {
  awaitingReview,
  pullPeople,
  type ReviewRecord,
  reviewSettled,
  reviewStep,
} from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { writeTarget } from "./issue-write.ts";
import { recordPeople, requestReview, type Target } from "./pull-people.ts";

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
  const people = pullPeople(pull, chosenApprovalMode(env));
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
      `SELECT result, attempts FROM pull_people_writes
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

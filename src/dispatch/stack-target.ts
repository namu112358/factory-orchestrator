/** 積む相手（下の層）のある実装の回の PR を、どこへ向けて作るかを決め、作った後の取り込みを頼む（判定は core/stack-target.ts） */
import { namingOf } from "../repository/naming.ts";
import type { PullHead } from "./core/open-pull.ts";
import { type Below, type StackTarget, stackTarget, unstacked } from "./core/stack-target.ts";
import type { UpdateBranchRequest } from "./core/update-branch.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";
import type { OpenedPull } from "./open-pull.ts";

/**
 * 下の PR は、台帳でなく GitHub から読む（台帳は出来事の遅れの分だけ古く、マージと、ただ閉じたのも分けていない）。
 * 積む相手が無ければ読まずに既定のブランチ。読めなければ null
 */
export async function stackTargetOf(
  env: Env,
  deps: Deps,
  below: Below | null,
): Promise<StackTarget | null> {
  const { baseBranch } = namingOf(env);
  if (below === null) return unstacked(baseBranch);
  try {
    const ask = await githubAsk(env, deps, 1);
    const route = "GET /repos/{owner}/{repo}/pulls/{pull_number}";
    return stackTarget(below, await ask(route, { pull_number: below.pr }), baseBranch);
  } catch (error) {
    console.error("下の層の PR を読めませんでした", { pr: below.pr }, error);
    return null;
  }
}

/** スタックにつなげたか（つなぐ相手でなければ undefined）。つなげなかった理由は、台帳に持たずログにだけ出す */
export function linkResult(
  target: StackTarget,
  { number: pr, stack }: OpenedPull,
): boolean | undefined {
  if (target.stackOn === null && !target.unlinkable) return undefined;
  if (stack?.linked === true) return true;
  const why = stack ?? "下の層の PR が、マージされずに閉じています";
  console.error("積んだ PR をスタックにつなげませんでした", { pr, why });
  return false;
}

/**
 * 下の層は squash で入るので、既定のブランチを取り込まないと、下の層の変更が差分に残る。PR はもうできているので、積めなくても `/done` は断らない。
 * 呼び直しで 2 回積まれても、受け手が頭の SHA の違いで 2 つめを捨てる
 */
export async function askCatchUp(
  env: Env,
  { issue, pr, sha }: { issue: number; pr: number; sha: PullHead["sha"] },
): Promise<void> {
  if (sha === null) {
    console.error("作った PR の頭を読めないので、取り込みを頼みません", { issue, pr });
    return;
  }
  const body: UpdateBranchRequest = { kind: "update-branch", issue, pr, sha, stacked: true };
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch([{ body }]);
  } catch (error) {
    console.error("積む回の PR の取り込みを頼めませんでした", { issue, pr }, error);
  }
}
